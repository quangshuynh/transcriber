"""The companion's settings, validated once at start and never changed while it runs."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

LOOPBACK = "127.0.0.1"
"""The only address the service listens on. Deliberately not configurable."""

DEFAULT_PORT = 28726
"""Unassigned by IANA, and below the ranges systems hand out to outgoing connections."""

WEBSITE_ORIGIN = "https://quangshuynh.github.io"
"""The published site. Origins have no path, so this covers every page of that account."""

GIB = 1024**3
LOOPBACK_NAMES = frozenset({"127.0.0.1", "localhost", "::1"})


class ConfigError(ValueError):
    """A setting that cannot be used, explained for the person who typed it."""


def parse_origin(value: str) -> str:
    """Accepts one exact website origin, written the way browsers send it.

    Wildcards, ``null``, paths, and plain ``http`` to other computers are refused: anything that
    matches here may ask to be paired.
    """
    explanation = f'"{value}" is not a website origin. Write it like https://example.com.'
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as error:
        raise ConfigError(explanation) from error
    host = parts.hostname or ""
    if parts.scheme not in {"https", "http"} or not host or "*" in value:
        raise ConfigError(explanation)
    if parts.scheme == "http" and host not in LOOPBACK_NAMES:
        raise ConfigError(f'"{value}" is not secure. Only https:// websites can be allowed.')
    default_port = 443 if parts.scheme == "https" else 80
    shown_host = f"[{host}]" if ":" in host else host
    origin = f"{parts.scheme}://{shown_host}"
    if port is not None and port != default_port:
        origin += f":{port}"
    if origin != value:
        raise ConfigError(explanation)
    return origin


def parse_media_host(value: str) -> tuple[str, int]:
    """Parses ``127.0.0.1:4321``, the form of the development-only media host option."""
    host, separator, port = value.rpartition(":")
    if not separator or host not in {"127.0.0.1", "::1"} or not port.isdigit():
        raise ConfigError(f'"{value}" is not a local test server. Write it like 127.0.0.1:4321.')
    return host, int(port)


def default_workspace() -> Path:
    """The user's own cache folder: private to the account, and safe for the system to clear."""
    home = Path.home()
    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA") or home / "AppData" / "Local")
        return base / "Transcriber Companion" / "workspace"
    if sys.platform == "darwin":
        return home / "Library" / "Caches" / "transcriber-companion"
    cache = os.environ.get("XDG_CACHE_HOME", "")
    base = Path(cache) if Path(cache).is_absolute() else home / ".cache"
    return base / "transcriber-companion"


@dataclass(frozen=True, slots=True)
class Config:
    """Everything the service needs to know to start."""

    port: int = DEFAULT_PORT
    origins: frozenset[str] = frozenset({WEBSITE_ORIGIN})
    workspace: Path = field(default_factory=default_workspace)
    max_file_bytes: int = 4 * GIB
    max_storage_bytes: int = 20 * GIB
    min_free_bytes: int = 1 * GIB
    max_active: int = 2
    max_imports: int = 50
    retain_seconds: float = 6 * 3600
    session_seconds: float = 12 * 3600
    pairing_seconds: float = 5 * 60
    ffmpeg: str | None = None
    media_hosts: frozenset[tuple[str, int]] = frozenset()
    """Local servers that may be retrieved from. For development and tests only."""

    def __post_init__(self) -> None:
        # 0 asks the system for a free port, which the tests use.
        if self.port != 0 and not 1024 <= self.port <= 65535:
            raise ConfigError("Choose a port from 1024 to 65535.")
        if not self.origins:
            raise ConfigError("Allow at least one website.")
        if not 1 <= self.max_active <= 4:
            raise ConfigError("Choose 1 to 4 imports at a time.")
        if self.max_file_bytes <= 0 or self.max_storage_bytes < self.max_file_bytes:
            raise ConfigError("The storage limit must be at least the size limit for one file.")
        if self.min_free_bytes < 0:
            raise ConfigError("The free space to keep cannot be negative.")
        if min(self.retain_seconds, self.session_seconds, self.pairing_seconds) <= 0:
            raise ConfigError("Durations must be longer than zero.")
