"""Decides which requests are answered at all, before any endpoint sees them.

Listening on 127.0.0.1 keeps other computers out, but not the browser on this one: every website the
user visits can try to reach a local port. The guard therefore checks each request for

- the exact ``Host`` this service is known by, which defeats DNS rebinding: a rebound name arrives
  with the attacker's host name;
- the exact ``Origin`` of an allowed website. Browsers set it and pages cannot change it, so other
  websites are refused, as are cross-site forms, images, and links;
- a ``cors`` fetch rather than a navigation or an embedded resource.

Responses name the one origin they are for. There is no wildcard, and no cookie is ever used, so a
request carries only the authority its page was given by pairing.
"""

from __future__ import annotations

import ipaddress
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass

from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .errors import CompanionError, ErrorCode
from .protocol import ErrorInfo, ErrorResponse

MAX_BODY_BYTES = 16 * 1024
"""Requests carry a link or a code. Nothing legitimate comes close to this."""

MAX_HEADER_BYTES = 16 * 1024

PUBLIC_PATHS = frozenset({"/health", "/ready"})
"""Tools on this computer may ask these without an origin; they reveal nothing about the user."""

ALLOWED_METHODS = ("GET", "POST", "PUT", "DELETE")
ALLOWED_HEADERS = frozenset({"authorization", "content-type", "if-range", "range"})
EXPOSED_HEADERS = ("Accept-Ranges", "Content-Length", "Content-Range", "ETag", "Retry-After")

_SECURITY_HEADERS = {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
}


def allowed_hosts(port: int) -> frozenset[str]:
    return frozenset({f"127.0.0.1:{port}", f"localhost:{port}"})


def error_response(error: CompanionError) -> Response:
    headers = {}
    if error.retry_after is not None:
        headers["Retry-After"] = str(max(1, round(error.retry_after)))
    return Response(
        ErrorResponse(error=ErrorInfo.of(error)).to_json(),
        status_code=error.status,
        headers=headers,
        media_type="application/json",
    )


class RequestGuard:
    """ASGI middleware applying the rules above, and the matching CORS and security headers."""

    def __init__(self, app: ASGIApp, *, hosts: frozenset[str], origins: frozenset[str]) -> None:
        self._app = app
        self._hosts = hosts
        self._origins = origins

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            # Startup and shutdown only: the server is configured without WebSocket support.
            if scope["type"] == "lifespan":
                await self._app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        origin = headers.get("origin")
        allowed = origin if origin in self._origins else None

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                response = MutableHeaders(scope=message)
                response.update(_SECURITY_HEADERS)
                response["vary"] = "Origin"
                if allowed is not None:
                    response["access-control-allow-origin"] = allowed
                    response["access-control-expose-headers"] = ", ".join(EXPOSED_HEADERS)
            await send(message)

        try:
            self._check(scope, headers)
        except CompanionError as error:
            if error.code in {ErrorCode.HOST_REFUSED, ErrorCode.ORIGIN_REFUSED}:
                allowed = None  # A page that may not be here learns nothing from the answer.
            await error_response(error)(scope, receive, send_with_headers)
            return
        if scope["method"] == "OPTIONS":
            await self._preflight(headers)(scope, receive, send_with_headers)
            return
        await self._app(scope, receive, send_with_headers)

    def _check(self, scope: Scope, headers: Headers) -> None:
        hosts = headers.getlist("host")
        if len(hosts) != 1 or hosts[0].lower() not in self._hosts:
            raise CompanionError(ErrorCode.HOST_REFUSED)
        client = scope.get("client")
        if client is None or not ipaddress.ip_address(client[0]).is_loopback:
            raise CompanionError(ErrorCode.REQUEST_REFUSED)

        origins = headers.getlist("origin")
        if not origins:
            typed_or_local = headers.get("sec-fetch-site", "none") == "none"
            if scope["method"] == "GET" and scope["path"] in PUBLIC_PATHS and typed_or_local:
                return
            raise CompanionError(ErrorCode.ORIGIN_REFUSED)
        if len(origins) != 1 or origins[0] not in self._origins:
            raise CompanionError(ErrorCode.ORIGIN_REFUSED)

        if headers.get("sec-fetch-mode", "cors") != "cors":
            raise CompanionError(ErrorCode.REQUEST_REFUSED)
        header_bytes = sum(len(name) + len(value) for name, value in headers.raw)
        length = headers.get("content-length", "0")
        if (
            header_bytes > MAX_HEADER_BYTES
            or not length.isdecimal()
            or int(length) > MAX_BODY_BYTES
        ):
            raise CompanionError(ErrorCode.REQUEST_TOO_LARGE)

    @staticmethod
    def _preflight(headers: Headers) -> Response:
        method = headers.get("access-control-request-method", "")
        requested = {
            name.strip().lower()
            for name in headers.get("access-control-request-headers", "").split(",")
            if name.strip()
        }
        if method not in ALLOWED_METHODS or not requested <= ALLOWED_HEADERS:
            return error_response(CompanionError(ErrorCode.REQUEST_REFUSED))
        return Response(
            status_code=204,
            headers={
                "Access-Control-Allow-Methods": ", ".join(ALLOWED_METHODS),
                "Access-Control-Allow-Headers": ", ".join(sorted(ALLOWED_HEADERS)),
                "Access-Control-Max-Age": "600",
            },
        )


@dataclass(slots=True)
class _Bucket:
    tokens: float
    updated: float


class RateLimiter:
    """Token buckets, one per purpose, so that no kind of request can crowd out another."""

    def __init__(
        self, limits: Mapping[str, tuple[int, float]], clock: Callable[[], float] = time.monotonic
    ) -> None:
        """``limits`` maps a purpose to its burst size and the seconds a full refill takes."""
        self._limits = limits
        self._clock = clock
        self._buckets: dict[str, _Bucket] = {}

    def check(self, purpose: str) -> None:
        """Counts one request, or raises with how long to wait."""
        burst, refill_seconds = self._limits[purpose]
        now = self._clock()
        bucket = self._buckets.setdefault(purpose, _Bucket(burst, now))
        rate = burst / refill_seconds
        bucket.tokens = min(burst, bucket.tokens + (now - bucket.updated) * rate)
        bucket.updated = now
        if bucket.tokens < 1:
            raise CompanionError(ErrorCode.RATE_LIMITED, retry_after=(1 - bucket.tokens) / rate)
        bucket.tokens -= 1
