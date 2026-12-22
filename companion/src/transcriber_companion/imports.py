"""Import jobs: from the link a website sent to the audio it can fetch.

The website names each import itself, after the item in its own queue. Asking for the same one again
therefore finds the same job: after a reload, after a lost connection, and, once paired again, even
after the companion was restarted. Imports belong to the website that asked for them; no other one
can see or touch them.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Coroutine
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from pydantic import ValidationError

from .audio import prepare
from .config import Config
from .errors import CompanionError, ErrorCode
from .logs import get_logger
from .protocol import (
    AudioInfo,
    ErrorInfo,
    ImportId,
    ImportState,
    ImportStatus,
    MediaMetadata,
    Message,
    Progress,
)
from .retrieval import Found, retrieve
from .retrieval_worker import PART, SOURCE
from .sources import Link, parse_link
from .tools import FFmpeg
from .workspace import ImportFolder, Workspace, folder_size

log = get_logger("imports")

SWEEP_SECONDS = 60.0
SPACE_CHECK_SECONDS = 1.0


class _Manifest(Message):
    """What a folder holds, written into it so that a restarted companion can carry on."""

    version: Literal[1] = 1
    origin: str
    id: ImportId
    key: str
    state: ImportState
    metadata: MediaMetadata | None
    audio: AudioInfo | None


@dataclass(slots=True, eq=False)
class _Import:
    origin: str
    id: str
    key: str
    """Recognizes the link without keeping it: links can contain access tokens."""
    folder: ImportFolder
    state: ImportState = ImportState.QUEUED
    progress: Progress = field(default_factory=Progress)
    metadata: MediaMetadata | None = None
    audio: AudioInfo | None = None
    error: ErrorInfo | None = None
    task: asyncio.Task[None] | None = None
    used: float = field(default_factory=time.monotonic)
    """When the website last asked about it."""

    @property
    def status(self) -> ImportStatus:
        return ImportStatus(
            id=self.id,
            state=self.state,
            progress=self.progress,
            metadata=self.metadata,
            audio=self.audio,
            error=self.error,
        )

    @property
    def file(self) -> Path | None:
        """The finished audio, if it is still there and still whole."""
        if self.audio is None:
            return None
        file = self.folder.file(f"audio.{self.audio.extension}")
        try:
            return file if self.folder.owned(file).stat().st_size == self.audio.bytes else None
        except (CompanionError, OSError):
            return None

    @property
    def resumable(self) -> bool:
        return any((self.folder.path / name).is_file() for name in (PART, SOURCE))

    def fail(self, error: CompanionError) -> None:
        self.state = ImportState.FAILED
        self.error = ErrorInfo.of(error)

    def save(self) -> None:
        manifest = _Manifest(
            origin=self.origin,
            id=self.id,
            key=self.key,
            state=self.state,
            metadata=self.metadata,
            audio=self.audio,
        )
        try:
            self.folder.write_manifest(manifest.to_json())
        except OSError:
            # Only a restart would need it. The import itself can go on without.
            log.warning("Could not record an import")


class Imports:
    """All imports of all websites, a few of them active at a time."""

    def __init__(self, config: Config, workspace: Workspace, ffmpeg: FFmpeg | None) -> None:
        self._config = config
        self._workspace = workspace
        self._ffmpeg = ffmpeg
        self._imports: dict[tuple[str, str], _Import] = {}
        self._slots = asyncio.Semaphore(config.max_active)
        self._background: set[asyncio.Task[None]] = set()

    # Life cycle.

    async def open(self) -> None:
        """Picks up what an earlier run left behind, and starts cleaning up regularly."""
        for folder in self._workspace.folders():
            if found := self._recover(folder):
                self._imports[found.origin, found.id] = found
        if self._imports:
            log.info("Recovered %d imports", len(self._imports))
        await self.sweep()
        self._in_background(self._sweep_regularly())

    async def close(self) -> None:
        """Stops all work. Files stay, so that interrupted imports can continue later."""
        tasks = [job.task for job in self._imports.values() if job.task is not None]
        tasks += self._background
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _recover(self, folder: ImportFolder) -> _Import | None:
        manifest = folder.read_manifest()
        if manifest is None or folder.expired(self._config.retain_seconds):
            return None
        try:
            known = _Manifest.model_validate_json(manifest)
        except ValidationError:
            return None
        if (known.origin, known.id) in self._imports or known.origin not in self._config.origins:
            return None
        job = _Import(
            known.origin, known.id, known.key, folder, known.state, metadata=known.metadata
        )
        if known.state is ImportState.READY:
            job.audio = known.audio
            return job if job.file else None
        job.fail(CompanionError(ErrorCode.INTERRUPTED))
        return job if job.resumable else None

    def _in_background(self, work: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(work)
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    # What websites can do.

    def get(self, origin: str, import_id: str) -> ImportStatus:
        return self._find(origin, import_id).status

    def request(self, origin: str, import_id: str, url: str) -> tuple[ImportStatus, bool]:
        """Starts an import, or continues one that failed. Returns whether it is a new one."""
        link = parse_link(url, self._config.media_hosts)
        job = self._imports.get((origin, import_id))
        if job is not None and job.key != link.key:
            del self._imports[origin, import_id]
            self._in_background(self._dispose(job))
            job = None
        created = job is None
        if job is None:
            if len(self._imports) >= self._config.max_imports:
                raise CompanionError(ErrorCode.TOO_MANY_IMPORTS)
            self._workspace.require(1)
            job = _Import(origin, import_id, link.key, self._workspace.create())
            self._imports[origin, import_id] = job
        job.used = time.monotonic()
        if job.task is None and job.file is None:
            job.state, job.progress, job.error = ImportState.QUEUED, Progress(), None
            job.task = asyncio.create_task(self._run(job, link))
        return job.status, created

    def audio(self, origin: str, import_id: str) -> tuple[Path, AudioInfo]:
        job = self._find(origin, import_id)
        file = job.file
        if file is None or job.audio is None:
            raise CompanionError(ErrorCode.AUDIO_NOT_READY)
        return file, job.audio

    async def remove(self, origin: str, import_id: str) -> None:
        """Cancels an import if it is still running, and deletes its files."""
        job = self._find(origin, import_id)
        del self._imports[origin, import_id]
        await self._dispose(job)

    async def remove_all(self, origin: str) -> None:
        jobs = [job for job in self._imports.values() if job.origin == origin]
        for job in jobs:
            del self._imports[job.origin, job.id]
        await asyncio.gather(*(self._dispose(job) for job in jobs))

    def _find(self, origin: str, import_id: str) -> _Import:
        job = self._imports.get((origin, import_id))
        if job is None:
            raise CompanionError(ErrorCode.NOT_FOUND)
        job.used = time.monotonic()
        return job

    # The work itself.

    async def _run(self, job: _Import, link: Link) -> None:
        try:
            async with self._slots:
                await self._bring(job, link)
        except CompanionError as error:
            job.fail(error)
            if not error.retryable:
                job.folder.empty()
        except Exception as error:
            log.error("An import failed unexpectedly", exc_info=error)
            job.fail(CompanionError(ErrorCode.INTERNAL))
        finally:
            job.task = None
            job.used = time.monotonic()
            job.save()

    async def _bring(self, job: _Import, link: Link) -> None:
        job.state = ImportState.CHECKING
        job.save()

        checked = time.monotonic()

        def check_space() -> None:
            """Other imports and other programs use the same disk, so once is not enough."""
            nonlocal checked
            if time.monotonic() - checked >= SPACE_CHECK_SECONDS:
                checked = time.monotonic()
                self._workspace.require(1)

        def found(what: Found) -> None:
            job.state = ImportState.RETRIEVING
            job.progress = Progress(total_bytes=what.total_bytes)
            job.metadata = MediaMetadata(
                source=link.source.info,
                title=what.title,
                creator=what.creator,
                webpage_url=link.page,
                duration_seconds=what.duration_seconds,
            )
            job.save()

        def received(progress: Progress) -> None:
            job.progress = progress
            check_space()

        def prepared(seconds: float, _size: int) -> None:
            job.progress = job.progress.model_copy(update={"prepared_seconds": seconds})
            check_space()

        source = job.folder.file(SOURCE)
        # An earlier attempt may have got this far, and failed only for want of FFmpeg or space.
        if job.metadata is None or not source.is_file():
            source = await retrieve(
                link,
                job.folder,
                max_bytes=self._config.max_file_bytes,
                free_bytes=self._workspace.free_bytes() + folder_size(job.folder.path),
                media_hosts=self._config.media_hosts,
                on_found=found,
                on_progress=received,
            )
        job.state = ImportState.PREPARING
        _, job.audio = await prepare(
            self._ffmpeg,
            job.folder,
            source,
            max_bytes=self._config.max_file_bytes,
            on_progress=prepared,
        )
        job.state = ImportState.READY

    # Cleaning up.

    async def _dispose(self, job: _Import) -> None:
        if job.task is not None:
            job.task.cancel()
            await asyncio.gather(job.task, return_exceptions=True)
        # A folder that cannot be deleted yet, because something still reads from it, is an orphan
        # from here on, and goes with the next sweep.
        await asyncio.to_thread(self._workspace.remove, job.folder)

    async def sweep(self) -> None:
        """Ends imports nobody asked about for a while, and deletes folders nothing refers to."""
        long_ago = time.monotonic() - self._config.retain_seconds
        forgotten = [job for job in self._imports.values() if job.used < long_ago]
        for job in forgotten:
            log.info("Removing an import nobody asks about")
            del self._imports[job.origin, job.id]
        await asyncio.gather(*(self._dispose(job) for job in forgotten))
        # Listed here and not in the thread, where a folder created meanwhile would look lost.
        for folder in self._workspace.orphans(job.folder for job in self._imports.values()):
            await asyncio.to_thread(self._workspace.remove, folder)

    async def _sweep_regularly(self) -> None:
        while True:
            await asyncio.sleep(SWEEP_SECONDS)
            try:
                await self.sweep()
            except OSError:
                log.warning("Could not clean up the workspace")
