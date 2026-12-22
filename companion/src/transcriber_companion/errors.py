"""Everything that can go wrong, as codes the website understands and sentences people can use.

Codes are part of the protocol: the website chooses its own wording from them, so an existing code
never changes meaning. Messages never repeat links, titles, or anything a remote server said.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class ErrorCode(StrEnum):
    # The request itself was refused.
    HOST_REFUSED = "host-refused"
    ORIGIN_REFUSED = "origin-refused"
    REQUEST_REFUSED = "request-refused"
    INVALID_REQUEST = "invalid-request"
    REQUEST_TOO_LARGE = "request-too-large"
    NOT_FOUND = "not-found"
    RATE_LIMITED = "rate-limited"
    INTERNAL = "internal"
    # Pairing and sessions.
    NOT_PAIRED = "not-paired"
    PAIRING_CODE_WRONG = "pairing-code-wrong"
    PAIRING_EXPIRED = "pairing-expired"
    # Imports.
    TOO_MANY_IMPORTS = "too-many-imports"
    AUDIO_NOT_READY = "audio-not-ready"
    INVALID_LINK = "invalid-link"
    INSECURE_LINK = "insecure-link"
    PRIVATE_ADDRESS = "private-address"
    UNSUPPORTED_SOURCE = "unsupported-source"
    NOT_MEDIA = "not-media"
    SEVERAL_RECORDINGS = "several-recordings"
    LIVE_STREAM = "live-stream"
    PROTECTED = "protected"
    SIGN_IN_REQUIRED = "sign-in-required"
    ACCESS_DENIED = "access-denied"
    UNAVAILABLE = "unavailable"
    UNREACHABLE = "unreachable"
    INTERRUPTED = "interrupted"
    NO_AUDIO = "no-audio"
    FILE_TOO_LARGE = "file-too-large"
    STORAGE_FULL = "storage-full"
    FFMPEG_REQUIRED = "ffmpeg-required"
    PREPARATION_FAILED = "preparation-failed"
    RETRIEVAL_FAILED = "retrieval-failed"


@dataclass(frozen=True, slots=True)
class _Description:
    status: int
    message: str
    retryable: bool = False


_DESCRIPTIONS: dict[ErrorCode, _Description] = {
    ErrorCode.HOST_REFUSED: _Description(421, "This address is not the companion's address."),
    ErrorCode.ORIGIN_REFUSED: _Description(403, "This website may not use the companion."),
    ErrorCode.REQUEST_REFUSED: _Description(403, "The companion does not accept this request."),
    ErrorCode.INVALID_REQUEST: _Description(400, "The companion could not read this request."),
    ErrorCode.REQUEST_TOO_LARGE: _Description(413, "This request is too large."),
    ErrorCode.NOT_FOUND: _Description(404, "The companion does not know this import."),
    ErrorCode.RATE_LIMITED: _Description(
        429, "Too many requests. Wait a moment, then try again.", retryable=True
    ),
    ErrorCode.INTERNAL: _Description(
        500, "The companion ran into a problem. Its window may say more.", retryable=True
    ),
    ErrorCode.NOT_PAIRED: _Description(401, "Connect to the companion again."),
    ErrorCode.PAIRING_CODE_WRONG: _Description(403, "That code is not right. Check it and retry."),
    ErrorCode.PAIRING_EXPIRED: _Description(410, "This code no longer works. Ask for a new one."),
    ErrorCode.TOO_MANY_IMPORTS: _Description(
        429, "Too many imports are waiting. Let some finish first.", retryable=True
    ),
    ErrorCode.AUDIO_NOT_READY: _Description(409, "The audio is not ready yet.", retryable=True),
    ErrorCode.INVALID_LINK: _Description(422, "This is not a link the companion can use."),
    ErrorCode.INSECURE_LINK: _Description(422, "Only secure https:// links can be imported."),
    ErrorCode.PRIVATE_ADDRESS: _Description(
        422, "This link leads to a private network, which the companion never opens."
    ),
    ErrorCode.UNSUPPORTED_SOURCE: _Description(422, "The companion does not support this website."),
    ErrorCode.NOT_MEDIA: _Description(422, "This link does not lead to audio or video."),
    ErrorCode.SEVERAL_RECORDINGS: _Description(
        422, "This page has several recordings. Use the link to a single one."
    ),
    ErrorCode.LIVE_STREAM: _Description(422, "Live streams cannot be imported."),
    ErrorCode.PROTECTED: _Description(422, "This media is copy-protected and cannot be imported."),
    ErrorCode.SIGN_IN_REQUIRED: _Description(
        422, "This media needs a sign-in. The companion never uses your accounts."
    ),
    ErrorCode.ACCESS_DENIED: _Description(422, "The website refused access to this media."),
    ErrorCode.UNAVAILABLE: _Description(422, "This media is not available, or no longer exists."),
    ErrorCode.UNREACHABLE: _Description(
        502, "The website could not be reached. Check your connection.", retryable=True
    ),
    ErrorCode.INTERRUPTED: _Description(502, "The download stopped early.", retryable=True),
    ErrorCode.NO_AUDIO: _Description(422, "This media has no sound."),
    ErrorCode.FILE_TOO_LARGE: _Description(422, "This media is larger than the companion's limit."),
    ErrorCode.STORAGE_FULL: _Description(
        507, "There is not enough free space for this import.", retryable=True
    ),
    ErrorCode.FFMPEG_REQUIRED: _Description(
        422, "This format needs FFmpeg. Install it, then restart the companion.", retryable=True
    ),
    ErrorCode.PREPARATION_FAILED: _Description(422, "The audio could not be prepared."),
    ErrorCode.RETRIEVAL_FAILED: _Description(
        502, "The website did not deliver this media.", retryable=True
    ),
}


class CompanionError(Exception):
    """A failure with a code the website knows, safe to send to it."""

    def __init__(
        self,
        code: ErrorCode,
        *,
        retry_after: float | None = None,
        attempts_left: int | None = None,
    ) -> None:
        description = _DESCRIPTIONS[code]
        super().__init__(description.message)
        self.code = code
        self.status = description.status
        self.message = description.message
        self.retryable = description.retryable
        self.retry_after = retry_after
        self.attempts_left = attempts_left
