#!/usr/bin/env python3
from __future__ import annotations

import argparse
import http.client
import io
import json
import statistics
import time
import urllib.parse
from dataclasses import dataclass

import zstandard


@dataclass(frozen=True)
class Result:
    seconds: float
    time_to_first_byte: float
    wire_bytes: int
    decoded_bytes: int
    content_encoding: str


def request_once(url: str, encoding: str, read_size: int) -> Result:
    parsed = urllib.parse.urlsplit(url)
    connection_class = (
        http.client.HTTPSConnection
        if parsed.scheme == "https"
        else http.client.HTTPConnection
    )
    connection = connection_class(parsed.hostname, parsed.port, timeout=120)
    target = urllib.parse.urlunsplit(("", "", parsed.path, parsed.query, ""))

    started_at = time.perf_counter()
    connection.request(
        "GET",
        target,
        headers={
            "Accept-Encoding": encoding,
            "User-Agent": "api-zstd-compression-benchmark/0.1",
        },
    )
    response = connection.getresponse()
    first_chunk = response.read(read_size)
    first_byte_at = time.perf_counter()
    remaining = response.read()
    finished_at = time.perf_counter()
    connection.close()

    if response.status != 200:
        raise RuntimeError(
            f"Request failed with HTTP {response.status}: "
            f"{(first_chunk + remaining)[:500]!r}",
        )

    wire_body = first_chunk + remaining
    content_encoding = response.getheader("Content-Encoding", "identity")
    if content_encoding == "zstd":
        with zstandard.ZstdDecompressor().stream_reader(
            io.BytesIO(wire_body),
        ) as reader:
            decoded = reader.read()
    elif content_encoding in {"", "identity"}:
        decoded = wire_body
    else:
        raise RuntimeError(f"Unexpected Content-Encoding: {content_encoding}")

    json.loads(decoded)
    return Result(
        seconds=finished_at - started_at,
        time_to_first_byte=first_byte_at - started_at,
        wire_bytes=len(wire_body),
        decoded_bytes=len(decoded),
        content_encoding=content_encoding or "identity",
    )


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Compare identity and zstd responses through CloudFront or ALB",
    )
    parser.add_argument(
        "base_url",
        help="Distribution or ALB base URL, for example https://abc.cloudfront.net",
    )
    parser.add_argument(
        "--path",
        default="/buffered?records=5000&text_size=256",
    )
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument(
        "--read-size",
        type=int,
        default=1,
        help="Bytes to read when measuring time-to-first-byte (default: 1)",
    )
    arguments = parser.parse_args()

    url = arguments.base_url.rstrip("/") + arguments.path
    for encoding in ("identity", "zstd"):
        results = [
            request_once(url, encoding, arguments.read_size)
            for _ in range(arguments.runs)
        ]
        elapsed = [result.seconds for result in results]
        ttfb = [result.time_to_first_byte for result in results]
        sample = results[-1]
        ratio = sample.wire_bytes / sample.decoded_bytes
        throughput = (
            sample.decoded_bytes / 1024 / 1024 / statistics.median(elapsed)
        )
        print(
            f"{encoding:8s} returned={sample.content_encoding:8s} "
            f"decoded={sample.decoded_bytes:10d}B "
            f"wire={sample.wire_bytes:10d}B ratio={ratio:.4f} "
            f"median={statistics.median(elapsed) * 1000:8.2f}ms "
            f"p50_ttfb={statistics.median(ttfb) * 1000:8.2f}ms "
            f"effective={throughput:8.2f}MiB/s",
        )


if __name__ == "__main__":
    main()
