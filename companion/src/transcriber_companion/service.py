"""The running companion: its settings, the tools it found, and the parts that hold state."""

from __future__ import annotations

import os
from dataclasses import dataclass, field

from . import __version__
from .config import Config
from .console import Notifier
from .imports import Imports
from .pairing import PairingDesk, Session
from .protocol import Capabilities, Health, Limits, Readiness, ToolStatus
from .security import RateLimiter
from .sources import SOURCES
from .tools import FFmpeg
from .workspace import Workspace

RATE_LIMITS = {
    # Each purpose has its own allowance: (burst, seconds until it is fully restored).
    "public": (60, 30),
    "pairing-start": (5, 60),
    "pairing-confirm": (10, 60),
    # Requests with a token that is not valid. Counted apart, so that guessing tokens can never
    # slow down a website that is connected.
    "unauthorized": (30, 60),
    "import": (100, 60),
    # Everything else a connected website does, mostly asking for progress.
    "session": (400, 20),
}


@dataclass(slots=True)
class Companion:
    config: Config
    workspace: Workspace
    yt_dlp: str
    ffmpeg: FFmpeg | None
    notifier: Notifier
    desk: PairingDesk = field(init=False)
    imports: Imports = field(init=False)
    limiter: RateLimiter = field(init=False)

    def __post_init__(self) -> None:
        self.limiter = RateLimiter(RATE_LIMITS)
        self.imports = Imports(self.config, self.workspace, self.ffmpeg)
        self.desk = PairingDesk(
            show_code=self.notifier.pairing_code,
            pairing_seconds=self.config.pairing_seconds,
            session_seconds=self.config.session_seconds,
        )

    def health(self) -> Health:
        return Health(version=__version__)

    def readiness(self) -> Readiness:
        folder = self.workspace.root
        writable = folder.is_dir() and os.access(folder, os.W_OK)
        space = writable and self.workspace.free_bytes() > 0
        return Readiness(
            ready=writable and space,
            workspace=writable,
            disk_space=space,
            yt_dlp=bool(self.yt_dlp),
            ffmpeg=self.ffmpeg is not None,
        )

    def capabilities(self, session: Session) -> Capabilities:
        return Capabilities(
            version=__version__,
            session_expires_at=round(session.expires_at * 1000),
            yt_dlp=ToolStatus(available=True, version=self.yt_dlp),
            ffmpeg=ToolStatus(
                available=self.ffmpeg is not None,
                version=self.ffmpeg.version if self.ffmpeg else None,
            ),
            sources=tuple(source.info for source in SOURCES),
            limits=Limits(
                max_file_bytes=self.config.max_file_bytes,
                max_active=self.config.max_active,
                retain_seconds=self.config.retain_seconds,
            ),
        )
