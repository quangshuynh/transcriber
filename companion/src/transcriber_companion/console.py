"""What the companion says in its own window. ASCII only, for every kind of terminal."""

from __future__ import annotations

from typing import Protocol

from .config import LOOPBACK, Config
from .tools import FFmpeg


def format_bytes(count: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if count < 1000 or unit == "GB":
            return f"{count:.0f} {unit}" if unit == "B" else f"{count:.1f} {unit}"
        count /= 1000
    raise AssertionError("unreachable")


class Notifier(Protocol):
    """How the service reaches the person at this computer."""

    def started(self, config: Config, port: int, yt_dlp: str, ffmpeg: FFmpeg | None) -> None: ...

    def pairing_code(self, origin: str, code: str, seconds: float) -> None: ...

    def paired(self, origin: str) -> None: ...


class Console:
    """Prints to the terminal. Pairing codes appear here and nowhere else, not even in the log."""

    def started(self, config: Config, port: int, yt_dlp: str, ffmpeg: FFmpeg | None) -> None:
        from . import __version__

        found = ffmpeg.version if ffmpeg else "not found: audio files work, video files need it"
        lines = [
            f"Transcriber companion {__version__}",
            "",
            f"  Address    http://{LOOPBACK}:{port} (this computer only)",
            f"  Websites   {', '.join(sorted(config.origins))}",
            f"  yt-dlp     {yt_dlp}",
            f"  FFmpeg     {found}",
            f"  Workspace  {config.workspace}",
            "",
            "To connect, open Transcriber in your browser, choose Import from URL, and select",
            "Connect companion. Leave this window open while you import. Ctrl+C stops it.",
        ]
        if config.media_hosts:
            hosts = ", ".join(f"{host}:{number}" for host, number in sorted(config.media_hosts))
            lines += ["", f"  DEVELOPMENT MODE: local media servers are allowed ({hosts})."]
        print("\n".join(lines), flush=True)

    def pairing_code(self, origin: str, code: str, seconds: float) -> None:
        print(
            f"\n{origin} asks to connect.\n"
            f"  Pairing code: {code}\n"
            f"  Type it on the website. It works once, for {round(seconds / 60)} minutes.\n"
            "  If you did not ask for this, ignore it.",
            flush=True,
        )

    def paired(self, origin: str) -> None:
        print(f"\nConnected to {origin}.", flush=True)
