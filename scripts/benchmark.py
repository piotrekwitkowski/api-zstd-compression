#!/usr/bin/env python3
from __future__ import annotations

import argparse
import http.client
import io
import json
import math
import re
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
    zstd_level: str
    server_compression_ms: float | None


def percentile(values: list[float], percentile_value: float) -> float:
    ordered = sorted(values)
    index = max(
        0,
        min(
            len(ordered) - 1,
            math.ceil(len(ordered) * percentile_value) - 1,
        ),
    )
    return ordered[index]


def compression_duration_ms(server_timing: str | None) -> float | None:
    if not server_timing:
        return None
    match = re.search(r"(?:^|,)\s*zstd;dur=([0-9.]+)", server_timing)
    return float(match.group(1)) if match else None


def compression_label(level: int) -> str:
    if level < 0:
        return f"fast {abs(level)}"
    if level == 0:
        return "default (0)"
    return f"level {level}"


def request_once(
    url: str,
    encoding: str,
    read_size: int,
    zstd_level: int | None = None,
) -> Result:
    parsed = urllib.parse.urlsplit(url)
    connection_class = (
        http.client.HTTPSConnection
        if parsed.scheme == "https"
        else http.client.HTTPConnection
    )
    connection = connection_class(parsed.hostname, parsed.port, timeout=120)
    target = urllib.parse.urlunsplit(("", "", parsed.path, parsed.query, ""))

    started_at = time.perf_counter()
    headers = {
        "Accept-Encoding": encoding,
        "User-Agent": "api-zstd-compression-benchmark/0.1",
    }
    if zstd_level is not None:
        headers["X-Zstd-Level"] = str(zstd_level)
    connection.request("GET", target, headers=headers)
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
        zstd_level=response.getheader("X-Zstd-Level", "-"),
        server_compression_ms=compression_duration_ms(
            response.getheader("Server-Timing"),
        ),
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
        "--warmups",
        type=int,
        default=2,
        help="Unmeasured requests before each configuration (default: 2)",
    )
    parser.add_argument(
        "--zstd-levels",
        default="-100,-50,-20,-10,-7,-5,-3,-2,-1,0,1,2,3,4,5",
        help="Comma-separated libzstd compression settings to compare",
    )
    parser.add_argument(
        "--read-size",
        type=int,
        default=1,
        help="Bytes to read when measuring time-to-first-byte (default: 1)",
    )
    arguments = parser.parse_args()

    url = arguments.base_url.rstrip("/") + arguments.path
    levels = [
        int(value.strip())
        for value in arguments.zstd_levels.split(",")
        if value.strip()
    ]
    configurations = [("identity", "identity", None)]
    configurations.extend(
        (compression_label(level), "zstd", level) for level in levels
    )
    for label, encoding, level in configurations:
        for _ in range(arguments.warmups):
            request_once(url, encoding, arguments.read_size, level)
        results = [
            request_once(url, encoding, arguments.read_size, level)
            for _ in range(arguments.runs)
        ]
        elapsed = [result.seconds for result in results]
        ttfb = [result.time_to_first_byte for result in results]
        server_compression = [
            result.server_compression_ms
            for result in results
            if result.server_compression_ms is not None
        ]
        sample = results[-1]
        ratio = sample.wire_bytes / sample.decoded_bytes
        throughput = (
            sample.decoded_bytes / 1024 / 1024 / statistics.median(elapsed)
        )
        compression_summary = (
            f"{statistics.median(server_compression):6.3f}ms"
            if server_compression
            else "     -"
        )
        print(
            f"{label:12s} returned={sample.content_encoding:8s} "
            f"level={sample.zstd_level:>4s} "
            f"decoded={sample.decoded_bytes:10d}B "
            f"wire={sample.wire_bytes:10d}B ratio={ratio:.4f} "
            f"median={statistics.median(elapsed) * 1000:8.2f}ms "
            f"p95={percentile(elapsed, 0.95) * 1000:8.2f}ms "
            f"p50_ttfb={statistics.median(ttfb) * 1000:8.2f}ms "
            f"p95_ttfb={percentile(ttfb, 0.95) * 1000:8.2f}ms "
            f"compress={compression_summary} "
            f"effective={throughput:8.2f}MiB/s",
        )


if __name__ == "__main__":
    main()
