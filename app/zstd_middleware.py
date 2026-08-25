from __future__ import annotations

import logging
import time
import urllib.parse
from dataclasses import dataclass
from typing import Iterable

import zstandard
from starlette.types import ASGIApp, Message, Receive, Scope, Send

LOGGER = logging.getLogger("zstd")

Header = tuple[bytes, bytes]


@dataclass(frozen=True)
class ZstdCompressionSettings:
    level: int = 3
    minimum_size: int = 1024
    flush_each_stream_chunk: bool = True
    allowed_override_levels: tuple[int, ...] = ()
    allow_query_overrides: bool = False


class ZstdCompressionMiddleware:
    """Negotiate zstd and compress both buffered and streaming ASGI responses."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        settings: ZstdCompressionSettings | None = None,
    ) -> None:
        self.app = app
        self.settings = settings or ZstdCompressionSettings()
        levels = {
            self.settings.level,
            *self.settings.allowed_override_levels,
        }
        self.compressors = {
            level: zstandard.ZstdCompressor(level=level) for level in levels
        }

    async def __call__(
        self,
        scope: Scope,
        receive: Receive,
        send: Send,
    ) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_headers = _headers_to_dict(scope.get("headers", []))
        query_parameters = urllib.parse.parse_qs(
            bytes(scope.get("query_string", b"")).decode("latin-1"),
            keep_blank_values=True,
        )
        accepts_zstd = _accepts_encoding(
            request_headers.get(b"accept-encoding", b"").decode("latin-1"),
            "zstd",
        )
        if (
            self.settings.allow_query_overrides
            and _query_value(query_parameters, "compression").lower()
            == "identity"
        ):
            accepts_zstd = False
        method = str(scope.get("method", "GET")).upper()
        path = str(scope.get("path", ""))
        compression_level = _compression_level(
            request_headers,
            default=self.settings.level,
            allowed_overrides=self.settings.allowed_override_levels,
            query_override=(
                _query_value(query_parameters, "zstd_level")
                if self.settings.allow_query_overrides
                else ""
            ),
        )
        compressor = self.compressors[compression_level]

        response_start: Message | None = None
        response_is_eligible = False
        start_sent = False
        stream_compressor: zstandard.backend_c.ZstdCompressionObj | None = None
        stream_input_bytes = 0
        stream_output_bytes = 0
        stream_compression_seconds = 0.0

        async def send_start(
            *,
            mode: str | None = None,
            content_length: int | None = None,
            original_length: int | None = None,
            compression_ms: float | None = None,
        ) -> None:
            nonlocal start_sent
            if start_sent:
                return
            if response_start is None:
                raise RuntimeError("Response body was sent before response start")

            headers = list(response_start.get("headers", []))
            if response_is_eligible:
                headers = _add_vary(headers, b"Accept-Encoding")
            if mode is not None:
                headers = _remove_headers(
                    headers,
                    {b"content-length", b"content-md5", b"etag"},
                )
                headers.append((b"content-encoding", b"zstd"))
                headers.append((b"x-compression-mode", mode.encode("ascii")))
                headers.append(
                    (b"x-zstd-level", str(compression_level).encode("ascii")),
                )
                if content_length is not None:
                    headers.append(
                        (b"content-length", str(content_length).encode("ascii")),
                    )
                if original_length is not None:
                    headers.append(
                        (
                            b"x-original-content-length",
                            str(original_length).encode("ascii"),
                        ),
                    )
                if compression_ms is not None:
                    headers = _append_server_timing(
                        headers,
                        f"zstd;dur={compression_ms:.3f}".encode("ascii"),
                    )

            await send({**response_start, "headers": headers})
            start_sent = True

        async def send_compressed(message: Message) -> None:
            nonlocal response_start
            nonlocal response_is_eligible
            nonlocal stream_compressor
            nonlocal stream_input_bytes
            nonlocal stream_output_bytes
            nonlocal stream_compression_seconds

            message_type = message["type"]
            if message_type == "http.response.start":
                response_start = message
                response_is_eligible = _response_can_be_compressed(
                    method=method,
                    status=int(message["status"]),
                    headers=message.get("headers", []),
                )
                return

            if message_type != "http.response.body":
                if not start_sent:
                    await send_start()
                await send(message)
                return

            body = bytes(message.get("body", b""))
            more_body = bool(message.get("more_body", False))
            should_compress = response_is_eligible and accepts_zstd

            if not should_compress:
                await send_start()
                await send(message)
                return

            if stream_compressor is None and not more_body:
                if len(body) < self.settings.minimum_size:
                    await send_start()
                    await send(message)
                    return

                started_at = time.perf_counter()
                compressed = compressor.compress(body)
                elapsed = time.perf_counter() - started_at
                await send_start(
                    mode="buffered",
                    content_length=len(compressed),
                    original_length=len(body),
                    compression_ms=elapsed * 1000,
                )
                await send(
                    {
                        **message,
                        "body": compressed,
                        "more_body": False,
                    },
                )
                _log_compression(
                    path=path,
                    mode="buffered",
                    input_bytes=len(body),
                    output_bytes=len(compressed),
                    seconds=elapsed,
                )
                return

            if stream_compressor is None:
                stream_compressor = compressor.compressobj()
                await send_start(mode="streamed")

            started_at = time.perf_counter()
            compressed_chunk = stream_compressor.compress(body)
            if more_body and self.settings.flush_each_stream_chunk:
                compressed_chunk += stream_compressor.flush(
                    zstandard.COMPRESSOBJ_FLUSH_BLOCK,
                )
            elif not more_body:
                compressed_chunk += stream_compressor.flush(
                    zstandard.COMPRESSOBJ_FLUSH_FINISH,
                )
            elapsed = time.perf_counter() - started_at

            stream_input_bytes += len(body)
            stream_output_bytes += len(compressed_chunk)
            stream_compression_seconds += elapsed
            await send(
                {
                    **message,
                    "body": compressed_chunk,
                    "more_body": more_body,
                },
            )

            if not more_body:
                _log_compression(
                    path=path,
                    mode="streamed",
                    input_bytes=stream_input_bytes,
                    output_bytes=stream_output_bytes,
                    seconds=stream_compression_seconds,
                )

        await self.app(scope, receive, send_compressed)


def _response_can_be_compressed(
    *,
    method: str,
    status: int,
    headers: Iterable[Header],
) -> bool:
    if method == "HEAD" or status < 200 or status in {204, 206, 304}:
        return False

    values = _headers_to_dict(headers)
    if b"content-encoding" in values:
        return False
    if b"content-range" in values:
        return False
    if b"no-transform" in values.get(b"cache-control", b"").lower():
        return False

    content_type = values.get(b"content-type", b"").split(b";", 1)[0].strip().lower()
    if content_type == b"text/event-stream":
        return False
    return (
        content_type.startswith(b"text/")
        or content_type == b"application/json"
        or content_type.endswith(b"+json")
        or content_type in
        {
            b"application/javascript",
            b"application/xml",
            b"application/x-ndjson",
            b"image/svg+xml",
        }
    )


def _compression_level(
    headers: dict[bytes, bytes],
    *,
    default: int,
    allowed_overrides: tuple[int, ...],
    query_override: str = "",
) -> int:
    if not allowed_overrides:
        return default
    raw_level = (
        query_override.encode("ascii", errors="ignore")
        if query_override
        else headers.get(b"x-zstd-level")
    )
    if not raw_level:
        return default
    try:
        requested_level = int(raw_level)
    except ValueError:
        return default
    return requested_level if requested_level in allowed_overrides else default


def _query_value(
    query_parameters: dict[str, list[str]],
    name: str,
) -> str:
    values = query_parameters.get(name, [])
    return values[-1].strip() if values else ""


def _accepts_encoding(header_value: str, encoding: str) -> bool:
    explicit_quality: float | None = None
    wildcard_quality: float | None = None

    for item in header_value.split(","):
        parts = [part.strip() for part in item.split(";")]
        coding = parts[0].lower()
        if not coding:
            continue
        quality = 1.0
        for parameter in parts[1:]:
            name, separator, value = parameter.partition("=")
            if separator and name.strip().lower() == "q":
                try:
                    quality = max(0.0, min(1.0, float(value.strip())))
                except ValueError:
                    quality = 0.0
        if coding == encoding:
            explicit_quality = quality
        elif coding == "*":
            wildcard_quality = quality

    if explicit_quality is not None:
        return explicit_quality > 0
    return wildcard_quality is not None and wildcard_quality > 0


def _headers_to_dict(headers: Iterable[Header]) -> dict[bytes, bytes]:
    result: dict[bytes, bytes] = {}
    for name, value in headers:
        lower_name = name.lower()
        if lower_name in result:
            result[lower_name] += b"," + value
        else:
            result[lower_name] = value
    return result


def _remove_headers(headers: list[Header], names: set[bytes]) -> list[Header]:
    return [(name, value) for name, value in headers if name.lower() not in names]


def _add_vary(headers: list[Header], value: bytes) -> list[Header]:
    existing_values = [
        current_value
        for name, current_value in headers
        if name.lower() == b"vary"
    ]
    without_vary = [
        (name, current_value)
        for name, current_value in headers
        if name.lower() != b"vary"
    ]
    tokens: list[bytes] = []
    for current_value in existing_values:
        tokens.extend(token.strip() for token in current_value.split(b","))
    if b"*" not in tokens and value.lower() not in {
        token.lower() for token in tokens
    }:
        tokens.append(value)
    if tokens:
        without_vary.append((b"vary", b", ".join(tokens)))
    return without_vary


def _append_server_timing(headers: list[Header], metric: bytes) -> list[Header]:
    values = [
        value for name, value in headers if name.lower() == b"server-timing"
    ]
    remaining = [
        (name, value)
        for name, value in headers
        if name.lower() != b"server-timing"
    ]
    values.append(metric)
    remaining.append((b"server-timing", b", ".join(values)))
    return remaining


def _log_compression(
    *,
    path: str,
    mode: str,
    input_bytes: int,
    output_bytes: int,
    seconds: float,
) -> None:
    ratio = output_bytes / input_bytes if input_bytes else 1.0
    throughput_mib_s = (
        input_bytes / 1024 / 1024 / seconds if seconds > 0 else 0.0
    )
    LOGGER.info(
        "zstd path=%s mode=%s input_bytes=%d output_bytes=%d ratio=%.4f "
        "compression_ms=%.3f throughput_mib_s=%.2f",
        path,
        mode,
        input_bytes,
        output_bytes,
        ratio,
        seconds * 1000,
        throughput_mib_s,
    )
