"""Saves the audio of one link to a file, for browsers that cannot reach the companion.

Safari does not let websites talk to programs on the same computer. This does the same work as an
import and leaves a file, which can then be added to Transcriber like any other.
"""

from __future__ import annotations

import asyncio
import itertools
import shutil
from collections.abc import Callable
from pathlib import Path

from .config import Config
from .console import format_bytes
from .errors import CompanionError
from .imports import Imports
from .protocol import AudioInfo, ImportState, ImportStatus
from .tools import find_ffmpeg
from .workspace import Workspace

_OWNER, _NAME = "command-line", "fetch"
POLL_SECONDS = 0.2


class OutputError(Exception):
    """The audio cannot be saved where it was asked for."""


def _describe(status: ImportStatus) -> str | None:
    # There is only this one import, so it never waits for a turn.
    if status.state in {ImportState.QUEUED, ImportState.CHECKING}:
        return "Checking the link..."
    if status.state is ImportState.RETRIEVING:
        total = status.progress.total_bytes
        return "Retrieving..." if total is None else f"Retrieving {format_bytes(total)}..."
    if status.state is ImportState.PREPARING:
        return "Preparing the audio..."
    return None


def _require_folder(output: Path) -> None:
    folder = output.absolute().parent
    if not folder.is_dir():
        raise OutputError(f"The folder {folder} does not exist.")


def _place(audio: Path, target: Path) -> None:
    """Puts the audio where it was asked for. Fails if there is a file already."""
    try:
        # A second name for the same file costs nothing, however large it is.
        target.hardlink_to(audio)
    except FileExistsError:
        raise
    except OSError:  # Another drive, or one without links.
        with target.open("xb") as copy, audio.open("rb") as original:
            shutil.copyfileobj(original, copy, 1024 * 1024)


def _save(audio: Path, output: Path, ending: str) -> Path:
    """Saves under the wanted name, or a numbered one when that is taken: nothing is replaced."""
    name = output.name[: -len(ending)] if output.suffix.lower() == ending else output.name
    for number in itertools.count(1):
        target = output.with_name(
            f"{name}{ending}" if number == 1 else f"{name} ({number}){ending}"
        )
        try:
            _place(audio, target)
        except FileExistsError:
            continue
        except OSError as error:
            raise OutputError(f"Could not save {target}: {error.strerror}.") from None
        return target
    raise AssertionError("unreachable")


async def fetch(
    config: Config, url: str, output: Path, say: Callable[[str], None]
) -> tuple[Path, AudioInfo]:
    """Retrieves one link and saves its audio. Returns the file, whose extension is added."""
    _require_folder(output)
    workspace = Workspace(
        config.workspace,
        max_bytes=config.max_storage_bytes,
        min_free_bytes=config.min_free_bytes,
    )
    workspace.open()
    imports = Imports(config, workspace, find_ffmpeg(config.ffmpeg))
    try:
        status, _ = imports.request(_OWNER, _NAME, url)
        said: str | None = None
        while not status.state.finished:
            if (line := _describe(status)) and line != said:
                say(line)
                said = line
            await asyncio.sleep(POLL_SECONDS)
            status = imports.get(_OWNER, _NAME)
        if status.error is not None:
            raise CompanionError(status.error.code)
        file, audio = imports.audio(_OWNER, _NAME)
        return _save(file, output, f".{audio.extension}"), audio
    finally:
        await imports.remove_all(_OWNER)
        await imports.close()
        workspace.close()
