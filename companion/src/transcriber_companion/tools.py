"""Finds the programs and libraries the companion builds on, and reports their versions."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass
from importlib import metadata
from pathlib import Path

from .processes import child_environment, creation_flags


@dataclass(frozen=True, slots=True)
class FFmpeg:
    """A working pair of ffmpeg and ffprobe."""

    ffmpeg: str
    ffprobe: str
    version: str


def describe_ffmpeg(ffmpeg: FFmpeg | None) -> str:
    return ffmpeg.version if ffmpeg else "not found: common formats work, others need it"


def yt_dlp_version() -> str:
    # Read from the package metadata: importing yt-dlp takes a second, and only the retrieval
    # process needs it.
    return metadata.version("yt-dlp")


def _version_of(program: str) -> str | None:
    try:
        output = subprocess.run(
            [program, "-hide_banner", "-version"],
            capture_output=True,
            check=True,
            stdin=subprocess.DEVNULL,
            timeout=15,
            env=child_environment(),
            creationflags=creation_flags(),
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    match = re.match(rb"ff(?:mpeg|probe) version (\S+)", output)
    return match.group(1).decode("ascii", "replace")[:40] if match else None


def _program(name: str) -> str | None:
    """Finds a program by its path, or by its name on the PATH, and returns the full path.

    Unlike ``shutil.which``, this does not look in the current folder, which comes first on Windows:
    it may be full of downloads, and none of them may run just because of its name.
    """
    if name != Path(name).name:
        return shutil.which(str(Path(name).absolute()))
    if sys.platform == "win32" and not name.lower().endswith(".exe"):
        name += ".exe"
    for folder in map(Path, os.get_exec_path()):
        if folder.is_absolute() and (found := shutil.which(str(folder / name))):
            return found
    return None


def find_ffmpeg(configured: str | None = None) -> FFmpeg | None:
    """Locates FFmpeg, either where the user pointed or on the PATH. Never downloads it.

    ffprobe comes with ffmpeg and is looked for beside it first, so the two always match.
    """
    ffmpeg = _program(configured or "ffmpeg")
    if ffmpeg is None:
        return None
    beside = Path(ffmpeg).with_name("ffprobe" + Path(ffmpeg).suffix)
    ffprobe = str(beside) if beside.is_file() else _program("ffprobe")
    if ffprobe is None:
        return None
    version = _version_of(ffmpeg)
    if version is None or _version_of(ffprobe) is None:
        return None
    return FFmpeg(ffmpeg=ffmpeg, ffprobe=ffprobe, version=version)
