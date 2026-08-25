from __future__ import annotations

import json
import logging
import os
import platform
from collections.abc import AsyncIterator

import zstandard
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from zstd_middleware import ZstdCompressionMiddleware, ZstdCompressionSettings

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)

def _environment_int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError as error:
        raise RuntimeError(f"{name} must be an integer") from error


def _environment_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _environment_int_tuple(name: str) -> tuple[int, ...]:
    raw = os.getenv(name, "")
    if not raw.strip():
        return ()
    try:
        return tuple(int(value.strip()) for value in raw.split(","))
    except ValueError as error:
        raise RuntimeError(f"{name} must be a comma-separated integer list") from error


def _environment_str_tuple(name: str) -> tuple[str, ...]:
    raw = os.getenv(name, "")
    return tuple(value.strip() for value in raw.split(",") if value.strip())


MAX_RESPONSE_BYTES = _environment_int(
    "MAX_RESPONSE_BYTES",
    64 * 1024 * 1024,
)
PUBLIC_WEB_ORIGINS = _environment_str_tuple("PUBLIC_WEB_ORIGINS")


class PublicResponseHeadersMiddleware:
    def __init__(
        self,
        app: ASGIApp,
        *,
        allowed_origins: tuple[str, ...],
    ) -> None:
        self.app = app
        self.allowed_origins = set(allowed_origins)

    async def __call__(
        self,
        scope: Scope,
        receive: Receive,
        send: Send,
    ) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_headers = {
            name.lower(): value for name, value in scope.get("headers", [])
        }
        origin = request_headers.get(b"origin", b"").decode("latin-1")

        async def send_with_timing_header(message: Message) -> None:
            if (
                message["type"] == "http.response.start"
                and origin in self.allowed_origins
            ):
                headers = list(message.get("headers", []))
                headers.append(
                    (b"timing-allow-origin", origin.encode("latin-1")),
                )
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_timing_header)


app = FastAPI(
    title="FastAPI zstd compression demo",
    version="0.1.0",
    docs_url="/docs",
)
app.add_middleware(
    ZstdCompressionMiddleware,
    settings=ZstdCompressionSettings(
        level=_environment_int("ZSTD_LEVEL", 3),
        minimum_size=_environment_int("ZSTD_MINIMUM_SIZE", 1024),
        flush_each_stream_chunk=_environment_bool(
            "ZSTD_STREAM_FLUSH_EACH_CHUNK",
            True,
        ),
        allowed_override_levels=_environment_int_tuple(
            "ZSTD_ALLOWED_LEVEL_OVERRIDES",
        ),
        allow_query_overrides=_environment_bool(
            "ZSTD_ALLOW_QUERY_OVERRIDES",
            False,
        ),
    ),
)
if PUBLIC_WEB_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(PUBLIC_WEB_ORIGINS),
        allow_methods=["GET", "HEAD", "OPTIONS"],
        allow_headers=[],
        expose_headers=[
            "Content-Encoding",
            "Content-Length",
            "Server-Timing",
            "Via",
            "X-Cache",
            "X-Compression-Mode",
            "X-Original-Content-Length",
            "X-Zstd-Level",
        ],
        max_age=3600,
    )
    app.add_middleware(
        PublicResponseHeadersMiddleware,
        allowed_origins=PUBLIC_WEB_ORIGINS,
    )


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/")
async def root(request: Request) -> dict[str, object]:
    return {
        "service": "FastAPI zstd compression demo",
        "accept_encoding_received": request.headers.get("accept-encoding"),
        "python": platform.python_version(),
        "machine": platform.machine(),
        "zstandard": zstandard.__version__,
        "endpoints": {
            "buffered": "/buffered?records=5000&text_size=256",
            "streamed": (
                "/streamed?records=5000&text_size=256&chunk_records=100"
            ),
            "passthrough": "/passthrough?size=65536",
        },
    }


@app.get("/buffered")
async def buffered(
    records: int = Query(default=5_000, ge=1, le=50_000),
    text_size: int = Query(default=256, ge=0, le=4_096),
) -> Response:
    _validate_estimated_size(records, text_size)
    content = _render_document(records, text_size)
    return Response(content=content, media_type="application/json")


@app.get("/streamed")
async def streamed(
    records: int = Query(default=5_000, ge=1, le=50_000),
    text_size: int = Query(default=256, ge=0, le=4_096),
    chunk_records: int = Query(default=100, ge=1, le=5_000),
) -> StreamingResponse:
    _validate_estimated_size(records, text_size)
    return StreamingResponse(
        _stream_document(records, text_size, chunk_records),
        media_type="application/json",
    )


@app.get("/passthrough")
async def passthrough(
    size: int = Query(default=65_536, ge=0, le=4 * 1024 * 1024),
) -> Response:
    pattern = bytes(range(256))
    body = (pattern * ((size + len(pattern) - 1) // len(pattern)))[:size]
    return Response(content=body, media_type="application/octet-stream")


@app.get("/already-compressed")
async def already_compressed(
    records: int = Query(default=1_000, ge=1, le=10_000),
    text_size: int = Query(default=256, ge=0, le=4_096),
) -> Response:
    _validate_estimated_size(records, text_size)
    body = zstandard.ZstdCompressor(level=3).compress(
        _render_document(records, text_size),
    )
    return Response(
        content=body,
        media_type="application/json",
        headers={"Content-Encoding": "zstd", "Vary": "Accept-Encoding"},
    )


def _validate_estimated_size(records: int, text_size: int) -> None:
    estimated_size = records * (text_size + 128)
    if estimated_size > MAX_RESPONSE_BYTES:
        raise HTTPException(
            status_code=400,
            detail=f"Requested response exceeds the {MAX_RESPONSE_BYTES} byte limit",
        )


def _row(index: int, text_size: int) -> bytes:
    seed = (
        f"record-{index:08d}: FastAPI dynamic JSON compression with zstd. "
        f"partition={index % 97:02d}; "
    )
    payload = (seed * ((text_size + len(seed) - 1) // len(seed)))[:text_size]
    return json.dumps(
        {
            "id": index,
            "partition": index % 97,
            "active": index % 7 != 0,
            "payload": payload,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")


def _render_document(records: int, text_size: int) -> bytes:
    rows = [_row(index, text_size) for index in range(records)]
    return b'{"records":[' + b",".join(rows) + b"]}"


async def _stream_document(
    records: int,
    text_size: int,
    chunk_records: int,
) -> AsyncIterator[bytes]:
    yield b'{"records":['
    first = True
    chunk = bytearray()
    for index in range(records):
        if not first:
            chunk.extend(b",")
        chunk.extend(_row(index, text_size))
        first = False
        if (index + 1) % chunk_records == 0:
            yield bytes(chunk)
            chunk.clear()
    if chunk:
        yield bytes(chunk)
    yield b"]}"
