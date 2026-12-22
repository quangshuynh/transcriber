"""The versioned protocol between the website and the companion.

Every message in either direction is one of these models, documented in docs/companion.md. Unknown
fields and wrong types are refused, so nothing unexpected gets further than the parser. ``/health``
answers the same way in every version, so a website can always tell which one it is talking to;
everything else lives under ``/v1``.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from pydantic.alias_generators import to_camel

from .errors import CompanionError, ErrorCode

SERVICE_NAME: Literal["transcriber-companion"] = "transcriber-companion"

PROTOCOL_VERSION = 1
"""The newest protocol this companion speaks."""

MINIMUM_PROTOCOL_VERSION = 1
"""The oldest protocol it still understands."""

MAX_LINK_LENGTH = 4096

ImportId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,100}$")]
Opaque = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{8,64}$")]
ShortText = Annotated[str, StringConstraints(max_length=300)]
Count = Annotated[int, Field(ge=0)]
Seconds = Annotated[float, Field(ge=0, allow_inf_nan=False)]


class Message(BaseModel):
    """Strict, immutable, and camelCase on the wire."""

    model_config = ConfigDict(
        alias_generator=to_camel,
        extra="forbid",
        frozen=True,
        populate_by_name=True,
        strict=True,
    )

    def to_json(self) -> str:
        return self.model_dump_json(by_alias=True)


class ProtocolRange(Message):
    current: int = PROTOCOL_VERSION
    minimum: int = MINIMUM_PROTOCOL_VERSION


class Health(Message):
    """Answers "is a companion running here, and can we talk?" before pairing."""

    service: Literal["transcriber-companion"] = SERVICE_NAME
    version: str
    protocol: ProtocolRange = ProtocolRange()


class Readiness(Message):
    """Whether imports can work right now. FFmpeg is optional and does not decide it."""

    ready: bool
    workspace: bool
    disk_space: bool
    yt_dlp: bool
    ffmpeg: bool


class PairingRequest(Message):
    """Empty, but sent as JSON: browsers then ask permission before sending it at all."""


class PairingStarted(Message):
    """The companion now shows a code, which only a person at this computer can read."""

    pairing_id: Opaque
    expires_in_seconds: Seconds


class PairingConfirmation(Message):
    pairing_id: Opaque
    code: Annotated[str, StringConstraints(min_length=1, max_length=32)]


class SessionCreated(Message):
    token: str
    expires_at: Count
    """Milliseconds since 1970, like every time in this protocol."""


class ToolStatus(Message):
    available: bool
    version: str | None = None


class SourceInfo(Message):
    id: str
    name: str
    kind: Literal["page", "file"]
    """``page``: links to a page of this website. ``file``: a direct link to a media file."""


class Limits(Message):
    max_file_bytes: Count
    max_active: Count
    retain_seconds: Seconds


class Capabilities(Message):
    version: str
    protocol: ProtocolRange = ProtocolRange()
    session_expires_at: Count
    yt_dlp: ToolStatus
    ffmpeg: ToolStatus
    sources: tuple[SourceInfo, ...]
    limits: Limits


class ImportRequest(Message):
    url: Annotated[str, StringConstraints(min_length=1, max_length=MAX_LINK_LENGTH)]


class ImportState(StrEnum):
    QUEUED = "queued"
    CHECKING = "checking"
    RETRIEVING = "retrieving"
    PREPARING = "preparing"
    READY = "ready"
    FAILED = "failed"

    @property
    def finished(self) -> bool:
        return self in {ImportState.READY, ImportState.FAILED}


class Progress(Message):
    """Measured values only. An unknown total stays ``null``; it is never estimated."""

    received_bytes: Count = 0
    total_bytes: Count | None = None
    prepared_seconds: Seconds | None = None


class MediaMetadata(Message):
    """What the source says about the media: never signed addresses, cookies, or headers."""

    source: SourceInfo
    title: ShortText | None = None
    creator: ShortText | None = None
    webpage_url: Annotated[str, StringConstraints(max_length=MAX_LINK_LENGTH)] | None = None
    duration_seconds: Seconds | None = None


class AudioInfo(Message):
    """The finished audio file waiting to be fetched."""

    bytes: Count
    content_type: str
    extension: str
    container: str
    codec: str | None = None
    duration_seconds: Seconds | None = None
    preparation: Literal["original", "extracted", "converted"]
    """``extracted``: copied out of a video unchanged. ``converted``: encoded again, losslessly."""


class ErrorInfo(Message):
    code: ErrorCode
    message: str
    retryable: bool
    retry_after_seconds: Seconds | None = None
    attempts_left: Count | None = None

    @classmethod
    def of(cls, error: CompanionError) -> ErrorInfo:
        return cls(
            code=error.code,
            message=error.message,
            retryable=error.retryable,
            retry_after_seconds=error.retry_after,
            attempts_left=error.attempts_left,
        )


class ErrorResponse(Message):
    error: ErrorInfo


class ImportStatus(Message):
    id: ImportId
    state: ImportState
    progress: Progress
    metadata: MediaMetadata | None = None
    audio: AudioInfo | None = None
    error: ErrorInfo | None = None


class ImportList(Message):
    imports: tuple[ImportStatus, ...]
