"""The HTTP endpoints. Each one parses, delegates, and answers with a protocol message."""

from __future__ import annotations

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import Response
from starlette.routing import Route
from starlette.types import ASGIApp

from .errors import CompanionError, ErrorCode
from .logs import get_logger
from .protocol import Message
from .security import RequestGuard, allowed_hosts, error_response
from .service import Companion

log = get_logger("app")


def answer(message: Message, status: int = 200) -> Response:
    return Response(message.to_json(), status_code=status, media_type="application/json")


async def _failed(_request: Request, error: Exception) -> Response:
    """Turns every failure into a protocol error; only unexpected ones are worth logging."""
    if isinstance(error, CompanionError):
        return error_response(error)
    if isinstance(error, HTTPException):
        known = {404: ErrorCode.NOT_FOUND, 405: ErrorCode.REQUEST_REFUSED}
        code = known.get(error.status_code, ErrorCode.INVALID_REQUEST)
        return error_response(CompanionError(code))
    log.error("Unexpected error in a request", exc_info=error)
    return error_response(CompanionError(ErrorCode.INTERNAL))


def create_app(companion: Companion, port: int) -> ASGIApp:
    """Builds the service for the port it is actually listening on."""

    async def health(_request: Request) -> Response:
        return answer(companion.health())

    async def ready(_request: Request) -> Response:
        readiness = await run_in_threadpool(companion.readiness)
        return answer(readiness, 200 if readiness.ready else 503)

    app = Starlette(
        routes=[
            Route("/health", health, methods=["GET"]),
            Route("/ready", ready, methods=["GET"]),
        ],
        exception_handlers=dict.fromkeys((CompanionError, HTTPException, Exception), _failed),
    )
    app.router.redirect_slashes = False
    # Outermost, so that error answers carry the same headers as every other answer.
    return RequestGuard(app, hosts=allowed_hosts(port), origins=companion.config.origins)
