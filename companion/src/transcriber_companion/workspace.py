"""The one folder the companion writes to, and the limits on it.

Every import gets a folder of its own with a random name; nothing a website or a media source says
ever becomes part of a path. The companion only deletes import folders inside a workspace it
created itself, which it recognizes by a marker file, and it never follows links out of it.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import secrets
import shutil
import sys
import time
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import IO

from .errors import CompanionError, ErrorCode
from .logs import get_logger

log = get_logger("workspace")

MARKER = "transcriber-companion-workspace"
MARKER_TEXT = (
    "Temporary files of the Transcriber companion. It deletes its import folders by itself;\n"
    "when the companion is not running, this whole folder can be deleted.\n"
)
_FOLDER_NAME = re.compile(r"[0-9a-f]{32}")
_FILE_NAME = re.compile(r"[a-z][a-z0-9]{0,31}(\.[a-z0-9]{1,8}){0,2}")
_MANIFEST = "import.json"


class WorkspaceError(Exception):
    """The workspace cannot be used, explained for the person who chose it."""


@dataclass(frozen=True, slots=True)
class ImportFolder:
    """A folder for one import."""

    path: Path

    def file(self, name: str) -> Path:
        """A file directly inside this folder. Names come from the companion, never from input."""
        if not _FILE_NAME.fullmatch(name):
            raise ValueError("Not a file name the companion uses.")
        return self.path / name

    def owned(self, path: Path) -> Path:
        """Checks a path another process reported: a regular file right here, not a link."""
        if path.parent != self.path or is_link(path) or not path.is_file():
            raise CompanionError(ErrorCode.INTERNAL)
        return path

    def files(self) -> list[Path]:
        return [entry for entry in self.path.iterdir() if entry.name != _MANIFEST]

    def rename(self, file: Path, to: Path) -> None:
        self.owned(file).replace(self.file(to.name))

    def discard(self, file: Path) -> None:
        self.owned(file).unlink()

    def write_manifest(self, manifest: dict[str, object]) -> None:
        """Records what this folder holds, replacing the old record in one step."""
        draft = self.path / f"{_MANIFEST}.new"
        draft.write_text(json.dumps(manifest), encoding="utf-8")
        draft.replace(self.path / _MANIFEST)

    def read_manifest(self) -> dict[str, object] | None:
        try:
            manifest = json.loads((self.path / _MANIFEST).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return manifest if isinstance(manifest, dict) else None

    def expired(self, retain_seconds: float) -> bool:
        """Whether nothing has changed in here for longer than imports are kept."""
        try:
            times = [entry.stat(follow_symlinks=False).st_mtime for entry in self.path.iterdir()]
            changed = max([self.path.stat().st_mtime, *times])
        except OSError:
            return True
        return time.time() - changed > retain_seconds


def is_link(path: Path) -> bool:
    """Whether a path leads somewhere else: a symbolic link, or on Windows also a junction."""
    try:
        details = path.lstat()
    except OSError:
        return False
    return path.is_symlink() or getattr(details, "st_reparse_tag", 0) != 0


def folder_size(folder: Path) -> int:
    """The bytes stored below a folder, without following links."""
    total = 0
    with contextlib.suppress(OSError), os.scandir(folder) as entries:
        for entry in entries:
            with contextlib.suppress(OSError):
                if entry.is_dir(follow_symlinks=False):
                    total += folder_size(Path(entry.path))
                else:
                    total += entry.stat(follow_symlinks=False).st_size
    return total


def _lock(file: IO[bytes]) -> bool:
    """Takes a lock the system releases by itself when the process ends, however it ends."""
    try:
        if sys.platform == "win32":
            import msvcrt

            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


class Workspace:
    """Creates, measures, and removes import folders within the configured limits."""

    def __init__(self, root: Path, *, max_bytes: int, min_free_bytes: int) -> None:
        self.root = root
        self._imports = root / "imports"
        self._max_bytes = max_bytes
        self._min_free_bytes = min_free_bytes
        self._lock_file: IO[bytes] | None = None

    def open(self) -> None:
        """Prepares the folder. Refuses one that holds anything the companion did not put there."""
        try:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            marker = self.root / MARKER
            if not marker.is_file():
                if any(self.root.iterdir()):
                    raise WorkspaceError(
                        f"{self.root} already holds other files.\n"
                        "Choose an empty folder for the companion's temporary files."
                    )
                marker.write_text(MARKER_TEXT, encoding="utf-8")
            if is_link(self._imports):
                raise WorkspaceError(f"{self._imports} is a link to another place.")
            self._imports.mkdir(mode=0o700, exist_ok=True)
            lock_file = (self.root / "lock").open("ab")
        except OSError as error:
            raise WorkspaceError(f"The workspace {self.root} cannot be used.") from error
        if not _lock(lock_file):
            lock_file.close()
            raise WorkspaceError("Another companion is already using this workspace.")
        self._lock_file = lock_file

    def close(self) -> None:
        if self._lock_file is not None:
            self._lock_file.close()
            self._lock_file = None

    def create(self) -> ImportFolder:
        path = self._imports / secrets.token_hex(16)
        path.mkdir(mode=0o700)
        return ImportFolder(path)

    def folders(self) -> Iterator[ImportFolder]:
        """The companion's own import folders. Anything else in there is left alone."""
        for entry in self._imports.iterdir():
            if self._is_import_folder(entry):
                yield ImportFolder(entry)

    def _is_import_folder(self, path: Path) -> bool:
        return (
            path.parent == self._imports
            and _FOLDER_NAME.fullmatch(path.name) is not None
            and not is_link(path)
            and path.is_dir()
        )

    def remove(self, folder: ImportFolder) -> bool:
        """Deletes one import's files. Returns False when the system still holds one open."""
        if not folder.path.exists():
            return True
        if self._lock_file is None or not self._is_import_folder(folder.path):
            raise ValueError("Not an import folder of this workspace.")
        shutil.rmtree(folder.path, ignore_errors=True)
        return not folder.path.exists()

    def remove_all_except(self, kept: Iterable[ImportFolder]) -> int:
        """Deletes import folders nothing refers to, such as those left by a crash."""
        keep = {folder.path for folder in kept}
        orphans = [folder for folder in self.folders() if folder.path not in keep]
        removed = sum(self.remove(folder) for folder in orphans)
        if removed:
            log.info("Removed %d leftover folders", removed)
        return removed

    def used_bytes(self) -> int:
        return folder_size(self._imports)

    def free_bytes(self) -> int:
        """What imports may still use: the smaller of the storage limit and the disk's space."""
        disk = shutil.disk_usage(self.root).free - self._min_free_bytes
        return max(0, min(disk, self._max_bytes - self.used_bytes()))

    def require(self, needed: int) -> None:
        """Fails before anything is written when it could not be finished."""
        if needed > self.free_bytes():
            raise CompanionError(ErrorCode.STORAGE_FULL)
