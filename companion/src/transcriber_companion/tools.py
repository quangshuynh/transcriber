"""Finds the programs and libraries the companion builds on, and reports their versions."""

from __future__ import annotations

import re
import shutil
import subprocess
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


def find_ffmpeg(configured: str | None = None) -> FFmpeg | None:
    """Locates FFmpeg, either where the user pointed or on the PATH. Never downloads it.

    ffprobe comes with ffmpeg and is looked for beside it first, so the two always match.
    """
    ffmpeg = shutil.which(configured or "ffmpeg")
    if ffmpeg is None:
        return None
    beside = Path(ffmpeg).with_name("ffprobe" + Path(ffmpeg).suffix)
    ffprobe = str(beside) if beside.is_file() else shutil.which("ffprobe")
    if ffprobe is None:
        return None
    version = _version_of(ffmpeg)
    if version is None or _version_of(ffprobe) is None:
        return None
    return FFmpeg(ffmpeg=ffmpeg, ffprobe=ffprobe, version=version)
