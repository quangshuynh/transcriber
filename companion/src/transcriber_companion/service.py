"""The running companion: its settings, the tools it found, and the parts that hold state."""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass

from . import __version__
from .config import Config
from .protocol import Health, Readiness
from .tools import FFmpeg


@dataclass(slots=True)
class Companion:
    config: Config
    yt_dlp: str
    ffmpeg: FFmpeg | None

    def health(self) -> Health:
        return Health(version=__version__)

    def readiness(self) -> Readiness:
        folder = self.config.workspace
        writable = folder.is_dir() and os.access(folder, os.W_OK)
        space = writable and shutil.disk_usage(folder).free > self.config.min_free_bytes
        return Readiness(
            ready=writable and space,
            workspace=writable,
            disk_space=space,
            yt_dlp=bool(self.yt_dlp),
            ffmpeg=self.ffmpeg is not None,
        )
