from __future__ import annotations

import asyncio
import io
from collections.abc import Awaitable, Callable
from typing import Any

import zstandard

from zstd_middleware import (
    ZstdCompressionMiddleware,
    ZstdCompressionSettings,
    _accepts_encoding,
)

Message = dict[str, Any]
TestApp = Callable[
    [dict[str, Any], Callable[[], Awaitable[Message]], Callable[[Message], Awaitable[None]]],
    Awaitable[None],
]


def _run_app(
    app: TestApp,
    *,
    accept_encoding: str = "zstd",
    extra_headers: list[tuple[bytes, bytes]] | None = None,
    query_string: bytes = b"",
) -> list[Message]:
    messages: list[Message] = []
    request_sent = False

    async def receive() -> Message:
        nonlocal request_sent
        if not request_sent:
            request_sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message: Message) -> None:
        messages.append(message)

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "https",
        "path": "/test",
        "raw_path": b"/test",
        "query_string": query_string,
        "headers": [
            (b"accept-encoding", accept_encoding.encode("ascii")),
            *(extra_headers or []),
        ],
        "client": ("127.0.0.1", 1234),
        "server": ("test", 443),
    }
    asyncio.run(app(scope, receive, send))
    return messages


def _headers(message: Message) -> dict[bytes, bytes]:
    return {name.lower(): value for name, value in message["headers"]}


def _body(messages: list[Message]) -> bytes:
    return b"".join(
        message.get("body", b"")
        for message in messages
        if message["type"] == "http.response.body"
    )


def test_buffered_response_is_compressed_with_content_length() -> None:
    original = (b'{"message":"compress me"}' * 200)

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(original)).encode()),
                ],
            },
        )
        await send(
            {
                "type": "http.response.body",
                "body": original,
                "more_body": False,
            },
        )

    app = ZstdCompressionMiddleware(
        inner_app,
        settings=ZstdCompressionSettings(minimum_size=64),
    )
    messages = _run_app(app)
    headers = _headers(messages[0])
    compressed = _body(messages)

    assert headers[b"content-encoding"] == b"zstd"
    assert headers[b"x-compression-mode"] == b"buffered"
    assert headers[b"x-zstd-level"] == b"3"
    assert int(headers[b"content-length"]) == len(compressed)
    assert int(headers[b"x-original-content-length"]) == len(original)
    assert b"Accept-Encoding" in headers[b"vary"]
    assert zstandard.ZstdDecompressor().decompress(compressed) == original


def test_streamed_response_is_incrementally_compressed() -> None:
    chunks = [b'{"records":[', b'{"id":1},', b'{"id":2}', b"]}"]
    original = b"".join(chunks)

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            },
        )
        for index, chunk in enumerate(chunks):
            await send(
                {
                    "type": "http.response.body",
                    "body": chunk,
                    "more_body": index < len(chunks) - 1,
                },
            )

    app = ZstdCompressionMiddleware(inner_app)
    messages = _run_app(app)
    headers = _headers(messages[0])
    body_messages = [
        message
        for message in messages
        if message["type"] == "http.response.body"
    ]

    assert headers[b"content-encoding"] == b"zstd"
    assert headers[b"x-compression-mode"] == b"streamed"
    assert b"content-length" not in headers
    assert len(body_messages) == len(chunks)
    assert any(message["body"] for message in body_messages[:-1])
    with zstandard.ZstdDecompressor().stream_reader(
        io.BytesIO(_body(messages)),
    ) as reader:
        assert reader.read() == original


def test_identity_response_is_unchanged_when_zstd_is_rejected() -> None:
    original = b"x" * 4096

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/plain")],
            },
        )
        await send({"type": "http.response.body", "body": original})

    messages = _run_app(
        ZstdCompressionMiddleware(inner_app),
        accept_encoding="gzip, zstd;q=0",
    )
    headers = _headers(messages[0])

    assert b"content-encoding" not in headers
    assert b"Accept-Encoding" in headers[b"vary"]
    assert _body(messages) == original


def test_existing_content_encoding_is_not_recompressed() -> None:
    original = b"already encoded"

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-encoding", b"br"),
                ],
            },
        )
        await send({"type": "http.response.body", "body": original})

    messages = _run_app(ZstdCompressionMiddleware(inner_app))
    headers = _headers(messages[0])

    assert headers[b"content-encoding"] == b"br"
    assert _body(messages) == original


def test_small_buffered_response_stays_uncompressed() -> None:
    original = b'{"ok":true}'

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            },
        )
        await send({"type": "http.response.body", "body": original})

    app = ZstdCompressionMiddleware(
        inner_app,
        settings=ZstdCompressionSettings(minimum_size=1024),
    )
    messages = _run_app(app)
    assert b"content-encoding" not in _headers(messages[0])
    assert _body(messages) == original


def test_accept_encoding_quality_values() -> None:
    assert _accepts_encoding("gzip, zstd", "zstd")
    assert _accepts_encoding("gzip, *;q=0.5", "zstd")
    assert not _accepts_encoding("gzip, zstd;q=0, *;q=1", "zstd")
    assert not _accepts_encoding("", "zstd")


def test_allow_listed_compression_level_override() -> None:
    original = b'{"payload":"' + (b"x" * 4096) + b'"}'

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            },
        )
        await send({"type": "http.response.body", "body": original})

    app = ZstdCompressionMiddleware(
        inner_app,
        settings=ZstdCompressionSettings(
            minimum_size=64,
            allowed_override_levels=(-100, -5, 1),
        ),
    )
    messages = _run_app(
        app,
        extra_headers=[(b"x-zstd-level", b"-100")],
    )

    assert _headers(messages[0])[b"x-zstd-level"] == b"-100"
    assert zstandard.ZstdDecompressor().decompress(_body(messages)) == original


def test_disallowed_compression_level_uses_default() -> None:
    original = b'{"payload":"' + (b"x" * 4096) + b'"}'

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            },
        )
        await send({"type": "http.response.body", "body": original})

    app = ZstdCompressionMiddleware(
        inner_app,
        settings=ZstdCompressionSettings(
            level=3,
            minimum_size=64,
            allowed_override_levels=(-5, 1),
        ),
    )
    messages = _run_app(
        app,
        extra_headers=[(b"x-zstd-level", b"22")],
    )

    assert _headers(messages[0])[b"x-zstd-level"] == b"3"


def test_query_override_can_force_identity_for_public_demo() -> None:
    original = b'{"payload":"' + (b"x" * 4096) + b'"}'

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            },
        )
        await send({"type": "http.response.body", "body": original})

    app = ZstdCompressionMiddleware(
        inner_app,
        settings=ZstdCompressionSettings(
            minimum_size=64,
            allow_query_overrides=True,
        ),
    )
    messages = _run_app(app, query_string=b"compression=identity")

    assert b"content-encoding" not in _headers(messages[0])
    assert _body(messages) == original


def test_query_override_can_select_allow_listed_level() -> None:
    original = b'{"payload":"' + (b"x" * 4096) + b'"}'

    async def inner_app(scope: Any, receive: Any, send: Any) -> None:
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            },
        )
        await send({"type": "http.response.body", "body": original})

    app = ZstdCompressionMiddleware(
        inner_app,
        settings=ZstdCompressionSettings(
            minimum_size=64,
            allowed_override_levels=(-5, 0, 1),
            allow_query_overrides=True,
        ),
    )
    messages = _run_app(app, query_string=b"zstd_level=-5")

    assert _headers(messages[0])[b"x-zstd-level"] == b"-5"

    default_messages = _run_app(app, query_string=b"zstd_level=0")
    assert _headers(default_messages[0])[b"x-zstd-level"] == b"0"
    assert (
        zstandard.ZstdDecompressor().decompress(_body(default_messages))
        == original
    )
