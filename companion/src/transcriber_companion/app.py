"""The HTTP endpoints. Each one parses, delegates, and answers with a protocol message."""

from __future__ import annotations

from typing import TypeVar

from pydantic import TypeAdapter, ValidationError
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import FileResponse, Response
from starlette.routing import Route
from starlette.types import ASGIApp

from .errors import CompanionError, ErrorCode
from .logs import get_logger
from .pairing import Session
from .protocol import (
    ImportId,
    ImportList,
    ImportRequest,
    Message,
    PairingConfirmation,
    PairingRequest,
    PairingStarted,
    SessionCreated,
)
from .security import MAX_BODY_BYTES, RequestGuard, allowed_hosts, error_response
from .service import Companion

log = get_logger("app")
M = TypeVar("M", bound=Message)
_IMPORT_ID: TypeAdapter[str] = TypeAdapter(ImportId)


def answer(message: Message, status: int = 200) -> Response:
    return Response(message.to_json(), status_code=status, media_type="application/json")


async def read(request: Request, model: type[M]) -> M:
    """Parses a JSON body into a protocol message, reading no more than one can need."""
    media_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    if media_type != "application/json":
        raise CompanionError(ErrorCode.INVALID_REQUEST)
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY_BYTES:
            raise CompanionError(ErrorCode.REQUEST_TOO_LARGE)
    try:
        return model.model_validate_json(bytes(body))
    except ValidationError:
        raise CompanionError(ErrorCode.INVALID_REQUEST) from None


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

    def session_of(request: Request) -> Session:
        """The session this request belongs to. Everything but health and pairing needs one."""
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        try:
            if scheme.lower() != "bearer":
                raise CompanionError(ErrorCode.NOT_PAIRED)
            session = companion.desk.authenticate(request.headers["origin"], token.strip())
        except CompanionError:
            companion.limiter.check("unauthorized")
            raise
        companion.limiter.check("session")
        return session

    async def health(_request: Request) -> Response:
        companion.limiter.check("public")
        return answer(companion.health())

    async def start_pairing(request: Request) -> Response:
        companion.limiter.check("pairing-start")
        await read(request, PairingRequest)
        pairing_id, seconds = companion.desk.start(request.headers["origin"])
        log.info("Showing a pairing code")
        return answer(PairingStarted(pairing_id=pairing_id, expires_in_seconds=seconds), 201)

    async def confirm_pairing(request: Request) -> Response:
        companion.limiter.check("pairing-confirm")
        confirmation = await read(request, PairingConfirmation)
        origin = request.headers["origin"]
        token, session = companion.desk.confirm(origin, confirmation.pairing_id, confirmation.code)
        companion.notifier.paired(origin)
        log.info("Paired")
        return answer(SessionCreated(token=token, expires_at=round(session.expires_at * 1000)), 201)

    async def capabilities(request: Request) -> Response:
        return answer(companion.capabilities(session_of(request)))

    async def end_session(request: Request) -> Response:
        session = session_of(request)
        if not companion.desk.revoke(session):
            # That was the website's last session, so nobody is left who could use its imports.
            await companion.imports.remove_all(session.origin)
        log.info("Disconnected")
        return Response(status_code=204)

    def import_of(request: Request) -> tuple[str, str]:
        """The website asking, and the import it asks about."""
        session = session_of(request)
        try:
            return session.origin, _IMPORT_ID.validate_python(request.path_params["id"])
        except ValidationError:
            raise CompanionError(ErrorCode.INVALID_REQUEST) from None

    async def list_imports(request: Request) -> Response:
        origin = session_of(request).origin
        return answer(ImportList(imports=tuple(companion.imports.of(origin))))

    async def put_import(request: Request) -> Response:
        origin, import_id = import_of(request)
        companion.limiter.check("import")
        wanted = await read(request, ImportRequest)
        status, created = companion.imports.request(origin, import_id, wanted.url)
        return answer(status, 201 if created else 200)

    async def get_import(request: Request) -> Response:
        return answer(companion.imports.get(*import_of(request)))

    async def delete_import(request: Request) -> Response:
        await companion.imports.remove(*import_of(request))
        return Response(status_code=204)

    async def get_audio(request: Request) -> Response:
        file, audio = companion.imports.audio(*import_of(request))
        if "," in request.headers.get("range", ""):
            raise CompanionError(ErrorCode.INVALID_REQUEST)  # One part at a time is enough.
        return FileResponse(file, media_type=audio.content_type)

    async def ready(_request: Request) -> Response:
        companion.limiter.check("public")
        readiness = await run_in_threadpool(companion.readiness)
        return answer(readiness, 200 if readiness.ready else 503)

    app = Starlette(
        routes=[
            Route("/health", health, methods=["GET"]),
            Route("/ready", ready, methods=["GET"]),
            Route("/v1/pairing", start_pairing, methods=["POST"]),
            Route("/v1/pairing/confirm", confirm_pairing, methods=["POST"]),
            Route("/v1/capabilities", capabilities, methods=["GET"]),
            Route("/v1/session", end_session, methods=["DELETE"]),
            Route("/v1/imports", list_imports, methods=["GET"]),
            Route("/v1/imports/{id}", put_import, methods=["PUT"]),
            Route("/v1/imports/{id}", get_import, methods=["GET"]),
            Route("/v1/imports/{id}", delete_import, methods=["DELETE"]),
            Route("/v1/imports/{id}/audio", get_audio, methods=["GET"]),
        ],
        exception_handlers=dict.fromkeys((CompanionError, HTTPException, Exception), _failed),
    )
    app.router.redirect_slashes = False
    # Outermost, so that error answers carry the same headers as every other answer.
    return RequestGuard(app, hosts=allowed_hosts(port), origins=companion.config.origins)
