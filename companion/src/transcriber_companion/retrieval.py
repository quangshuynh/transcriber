"""Runs the retrieval process and turns its events into progress, a result, or an error."""

from __future__ import annotations

import asyncio
import json
import logging
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Annotated, Literal

from pydantic import Field, TypeAdapter, ValidationError

from .errors import CompanionError, ErrorCode
from .logs import get_logger
from .processes import confined_process
from .protocol import Count, Message, Progress, Seconds, ShortText
from .retrieval_worker import SOURCE
from .sources import Link
from .workspace import ImportFolder

log = get_logger("retrieval")

CHECK_SECONDS = 120.0
"""How long finding out what a link leads to may take."""

STALL_SECONDS = 180.0
"""How long a download may stay silent. yt-dlp gives up and retries well before this."""


class Found(Message):
    """What the website says about the recording."""

    event: Literal["found"]
    title: ShortText | None
    creator: ShortText | None
    duration_seconds: Seconds | None
    total_bytes: Count | None


class _Received(Message):
    event: Literal["progress"]
    received_bytes: Count
    total_bytes: Count | None


class _Finished(Message):
    event: Literal["finished"]


class _Failed(Message):
    event: Literal["failed"]
    code: ErrorCode
    detail: str


_EVENT: TypeAdapter[Found | _Received | _Finished | _Failed] = TypeAdapter(
    Annotated[Found | _Received | _Finished | _Failed, Field(discriminator="event")]
)


def _command() -> list[str]:
    # The same Python with the same packages, but blind to PYTHON* variables and without the
    # working directory on its import path, because that is where downloaded files go.
    return [
        *(sys.executable, "-E", "-P", "-B", "-X", "utf8"),
        *("-m", "transcriber_companion.retrieval_worker"),
    ]


async def retrieve(
    link: Link,
    folder: ImportFolder,
    *,
    max_bytes: int,
    free_bytes: int,
    media_hosts: frozenset[tuple[str, int]],
    on_found: Callable[[Found], None],
    on_progress: Callable[[Progress], None],
) -> Path:
    """Downloads one recording into its folder and returns the file."""
    # Sent over standard input: other users of this computer can see command lines.
    request = {
        "url": link.url,
        "extractor": link.source.extractor,
        "maxBytes": max_bytes,
        "freeBytes": free_bytes,
        "mediaHosts": sorted(media_hosts),
    }
    line = json.dumps(request).encode() + b"\n"
    async with confined_process(_command(), folder=folder.path, stdin=line) as process:
        assert process.stdout is not None  # noqa: S101 - It was started with a pipe.
        patience = CHECK_SECONDS
        while True:
            try:
                answer = await asyncio.wait_for(process.stdout.readline(), patience)
                event = _EVENT.validate_json(answer) if answer else None
            except TimeoutError:
                log.warning("The retrieval process went silent")
                raise CompanionError(
                    ErrorCode.UNREACHABLE if patience == CHECK_SECONDS else ErrorCode.INTERRUPTED
                ) from None
            except (ValidationError, ValueError):
                log.warning("The retrieval process sent something unexpected")
                raise CompanionError(ErrorCode.INTERNAL) from None
            match event:
                case Found():
                    patience = STALL_SECONDS
                    on_found(event)
                case _Received():
                    on_progress(
                        Progress(received_bytes=event.received_bytes, total_bytes=event.total_bytes)
                    )
                case _Failed():
                    level = logging.WARNING if event.code is ErrorCode.INTERNAL else logging.INFO
                    log.log(level, "Retrieval failed: %s (%s)", event.code, event.detail)
                    raise CompanionError(event.code)
                case _Finished():
                    return folder.owned(folder.file(SOURCE))
                case None:
                    log.warning("The retrieval process ended unexpectedly")
                    raise CompanionError(ErrorCode.INTERNAL)
