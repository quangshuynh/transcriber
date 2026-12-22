"""Retrieves one recording with yt-dlp, in a process of its own.

The companion starts this with the import's folder as working directory and one JSON line on
standard input. It answers with one JSON line per event on standard output and leaves the media in
``source.media``, or in ``source.media.part`` when it is interrupted, to continue from later.

yt-dlp runs with everything beyond that switched off: no cookies, saved passwords, or sign-ins, no
region workarounds, no plugins, no JavaScript runtimes, no other programs, and only the one
extractor the link belongs to. See ``guard.py`` for what holds even if yt-dlp is misled.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import sys
import threading
import time
from collections.abc import Iterable, Iterator, Mapping
from pathlib import Path
from typing import Any, NoReturn

from . import __version__
from .errors import ErrorCode
from .guard import Guard, Refused

SOURCE = "source.media"
PART = f"{SOURCE}.part"
STATE = "source.json"

# fmt: off
AUDIO_EXTENSIONS = frozenset({
    "aac", "ac3", "aif", "aiff", "amr", "ape", "flac", "m4a", "mka", "mp2", "mp3", "oga", "ogg",
    "opus", "shn", "wav", "weba", "wma", "wv",
})
BROWSER_EXTENSIONS = frozenset({
    "aac", "flac", "m4a", "m4v", "mka", "mkv", "mov", "mp3", "mp4", "oga", "ogg", "ogv", "opus",
    "ts", "wav", "weba", "webm",
})
"""What the website can decode by itself, without FFmpeg converting it first."""
OTHER_EXTENSIONS = frozenset({
    "bmp", "djv", "djvu", "gif", "jpe", "jpeg", "jpg", "mid", "midi", "pdf", "png", "stl", "svg",
    "tif", "tiff", "webp", "xcf",
})
"""What else Wikimedia Commons collects: pictures, documents, models, and sheet music."""
# fmt: on

LARGE = 500 * 1024**2
"""Above this, a smaller copy is preferred to the original: Whisper hears no difference."""

PROGRESS_SECONDS = 0.25

USER_AGENT = f"Transcriber-Companion/{__version__} (https://github.com/quangshuynh/transcriber)"
"""How websites see the companion. The same for everyone: it says nothing about the user."""


class Stop(BaseException):
    """Ends the retrieval with a known reason, past every handler in yt-dlp."""

    def __init__(self, code: ErrorCode) -> None:
        super().__init__(code.value)
        self.code = code


class Output:
    """The only thing that writes to the real standard output; libraries may print elsewhere."""

    def __init__(self) -> None:
        self._stream = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
        os.dup2(2, 1)
        sys.stdout = sys.stderr

    def send(self, event: str, **fields: object) -> None:
        self._stream.write(json.dumps({"event": event, **fields}) + "\n")
        self._stream.flush()


def has_only_audio(media: Mapping[str, Any]) -> bool:
    """Whether a file has no video, as far as the website says; many leave the codecs out."""
    if media.get("vcodec") == "none":
        return True
    if media.get("vcodec") or media.get("height"):
        return False
    return media.get("ext") in AUDIO_EXTENSIONS


def choose_file(offered: Iterable[Mapping[str, Any]], limit: int) -> Mapping[str, Any]:
    """Picks what to retrieve from the files a page offers, listed from worst to best.

    An audio-only file beats any video, and one the browser can decode beats one that needs
    converting. Among those it is the best one, which for both supported websites is the uploader's
    original, unless that is very large. If there is only video, the smallest one will do, because
    only its sound is used.
    """
    files = [file for file in offered if file.get("protocol") in {"http", "https"}]
    if not files:
        raise Stop(ErrorCode.UNAVAILABLE)
    files = [file for file in files if file.get("ext") not in OTHER_EXTENSIONS]
    if not files:
        raise Stop(ErrorCode.NOT_MEDIA)
    files = [file for file in files if file.get("acodec") != "none"]
    if not files:
        raise Stop(ErrorCode.NO_AUDIO)
    files = [file for file in files if (file.get("filesize") or 0) <= limit]
    if not files:
        raise Stop(ErrorCode.FILE_TOO_LARGE)

    def rank(position: int) -> tuple[bool, bool, bool, int]:
        file = files[position]
        size = file.get("filesize") or 0
        readable = file.get("ext") in BROWSER_EXTENSIONS
        if has_only_audio(file):
            return True, readable, size <= LARGE, position
        return False, readable, size > 0, -size

    return files[max(range(len(files)), key=rank)]


def clean_text(value: object) -> str | None:
    """Text from a website as one plain line: no control or direction-changing characters."""
    if not isinstance(value, str):
        return None
    joiners = "\u200c\u200d"  # Invisible, but part of how some languages and emoji are written.
    visible = "".join(c if c.isprintable() or c in joiners else " " for c in value)
    return " ".join(visible.split())[:300].strip() or None


def creator_of(info: Mapping[str, Any]) -> str | None:
    """Who made or uploaded it. Some archives name the uploader by email address: left out."""
    creators = info.get("creators")
    names = [clean_text(name) for name in creators] if isinstance(creators, list) else []
    names = names or [clean_text(info.get("uploader"))]
    shown = [name for name in names if name and not re.search(r"\S@\S+\.\S", name)]
    return clean_text(", ".join(shown[:3]))


def causes(error: BaseException | None) -> Iterator[BaseException]:
    """An exception and everything that led to it, including where yt-dlp keeps the cause."""
    waiting, seen = [error], set[int]()
    while waiting:
        current = waiting.pop(0)
        if current is None or id(current) in seen:
            continue
        seen.add(id(current))
        yield current
        details = getattr(current, "exc_info", None)
        waiting += [
            getattr(current, "cause", None),
            details[1] if isinstance(details, tuple) and len(details) > 1 else None,
            current.__cause__,
            current.__context__,
        ]


class Retrieval:
    """One recording, from its link to the file on disk."""

    def __init__(self, request: Mapping[str, Any], output: Output) -> None:
        self._url: str = request["url"]
        self._extractor: str = request["extractor"]
        self._max_bytes: int = request["maxBytes"]
        self._free_bytes: int = request["freeBytes"]
        self._media_hosts = frozenset((host, port) for host, port in request["mediaHosts"])
        self._output = output
        self._reported = 0.0
        self._total: int | None = None
        self._same: dict[str, Any] = {}
        self._received = 0

    def run(self) -> None:
        import yt_dlp
        from yt_dlp.networking._urllib import UrllibRH

        class Client(yt_dlp.YoutubeDL):  # type: ignore[misc]
            """yt-dlp with one network stack, which is the one the guard watches."""

            def build_request_director(self, _handlers: object, _preferences: object = None) -> Any:
                return super().build_request_director([UrllibRH], None)

        with Client(self._options(yt_dlp.version.__version__)) as client:
            # Only now: while yt-dlp sets itself up, Python looks up the version of Windows. When
            # Windows is too busy to answer, it runs a system command, which the guard would stop.
            Guard(Path.cwd(), self._media_hosts).install()
            info = self._only_item(client, client.extract_info(self._url, download=False))
            self._check_kind(info)
            if not info.get("url"):
                raise Stop(ErrorCode.UNAVAILABLE)
            size = info.get("filesize")
            self._total = size if isinstance(size, int) and size > 0 else None
            self._output.send(
                "found",
                title=None if info.get("direct") else clean_text(info.get("title")),
                creator=creator_of(info),
                durationSeconds=info.get("duration") or None,
                totalBytes=self._total,
            )
            self._check_size(0, self._total)
            self._continue_only_the_same(info["url"])
            client.process_info(dict(info))
        if not Path(SOURCE).is_file():
            raise Stop(ErrorCode.INTERRUPTED if self._received else ErrorCode.RETRIEVAL_FAILED)
        self._output.send("finished")

    def _options(self, version: str) -> dict[str, Any]:
        return {
            "allowed_extractors": [re.escape(self._extractor)],
            "cachedir": False,
            "continuedl": True,
            "extractor_retries": 1,
            "fixup": "never",
            "format": lambda context: [choose_file(context["formats"], self._max_bytes)],
            # On by default: yt-dlp would send a made-up address from a country that has access.
            "geo_bypass": False,
            # Says who asks, with a page to turn to, as Wikimedia's rules for programs want it.
            # Pretending to be a browser would be dishonest, and Wikimedia turns that away.
            "http_headers": {"User-Agent": f"{USER_AGENT} yt-dlp/{version}"},
            "ignore_no_formats_error": True,
            "js_runtimes": {},
            "logger": _Silent(),
            "noplaylist": True,
            "noprogress": True,
            "outtmpl": {"default": SOURCE},
            # Two are enough to know that there are several.
            "playlist_items": "1:2",
            "progress_hooks": [self._progress],
            # Straight to the website: behind a proxy, the guard could not see where a link leads.
            "proxy": "",
            "quiet": True,
            "retries": 4,
            "retry_sleep_functions": {"http": lambda n: min(2**n, 8)},
            "socket_timeout": 20,
            "updatetime": False,
        }

    @staticmethod
    def _only_item(client: Any, info: Any) -> dict[str, Any]:
        if not isinstance(info, dict):
            raise Stop(ErrorCode.UNAVAILABLE)
        if info.get("_type", "video") == "video":
            return info
        entries = [entry for entry in info.get("entries") or () if entry]
        if not entries:
            raise Stop(ErrorCode.NOT_MEDIA)
        if len(entries) > 1:
            raise Stop(ErrorCode.SEVERAL_RECORDINGS)
        return dict(entries[0])

    def _check_kind(self, info: Mapping[str, Any]) -> None:
        if info.get("_has_drm"):
            raise Stop(ErrorCode.PROTECTED)
        if info.get("is_live") or info.get("live_status") in {"is_live", "is_upcoming"}:
            raise Stop(ErrorCode.LIVE_STREAM)
        if self._extractor == "generic" and not info.get("direct"):
            # A web page. yt-dlp may have found media in it, but this version only takes files.
            raise Stop(self._not_a_file())

    def _not_a_file(self) -> ErrorCode:
        """Tells a website yt-dlp knows but the companion does not support from any other page."""
        from yt_dlp.extractor import gen_extractor_classes

        known = any(
            extractor.IE_NAME != "generic" and extractor.suitable(self._url)
            for extractor in gen_extractor_classes()
        )
        return ErrorCode.UNSUPPORTED_SOURCE if known else ErrorCode.NOT_MEDIA

    def code_for(self, error: BaseException) -> ErrorCode:
        """What a failure in yt-dlp means to the person waiting."""
        from yt_dlp.networking.exceptions import HTTPError, TransportError, UnsupportedRequest
        from yt_dlp.utils import ContentTooShortError, GeoRestrictedError, UnsupportedError

        chain = list(causes(error))
        for cause in chain:
            if isinstance(cause, HTTPError):
                if cause.status in {401, 407}:
                    return ErrorCode.SIGN_IN_REQUIRED
                if cause.status in {402, 403, 451}:
                    return ErrorCode.ACCESS_DENIED
                if cause.status in {404, 410}:
                    return ErrorCode.UNAVAILABLE
                return ErrorCode.RETRIEVAL_FAILED
            if isinstance(cause, GeoRestrictedError):
                return ErrorCode.ACCESS_DENIED
            if isinstance(cause, (UnsupportedError, UnsupportedRequest)):
                return self._not_a_file()
            # 112 is how Windows says that the disk is full.
            if isinstance(cause, OSError) and (
                cause.errno == errno.ENOSPC or getattr(cause, "winerror", None) == 112
            ):
                return ErrorCode.STORAGE_FULL
        if self._received:
            return ErrorCode.INTERRUPTED
        if any(isinstance(cause, (TransportError, ContentTooShortError)) for cause in chain):
            return ErrorCode.UNREACHABLE
        return ErrorCode.RETRIEVAL_FAILED

    def _check_size(self, received: int, total: int | None) -> None:
        expected = max(received, total or 0)
        if expected > self._max_bytes:
            raise Stop(ErrorCode.FILE_TOO_LARGE)
        if expected > self._free_bytes:
            raise Stop(ErrorCode.STORAGE_FULL)

    def _continue_only_the_same(self, url: str) -> None:
        """Keeps an interrupted download only if it is the start of this very file."""
        self._same = {"file": hashlib.sha256(url.encode()).hexdigest(), "bytes": self._total}
        part = Path(PART)
        try:
            known = json.loads(Path(STATE).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            known = {}
        if part.exists() and known.get("file") == self._same["file"]:
            self._same["bytes"] = self._total or known.get("bytes")
        else:
            part.unlink(missing_ok=True)
        self._remember()

    def _remember(self) -> None:
        Path(STATE).write_text(json.dumps(self._same), encoding="utf-8")

    def _check_unchanged(self, total: int | None) -> None:
        """A file that has another size by now was replaced: its two parts must not be joined."""
        if total is None or total == self._same["bytes"]:
            return
        replaced = self._same["bytes"] is not None
        self._same = {"file": None, "bytes": None} if replaced else self._same | {"bytes": total}
        self._remember()
        if replaced:
            raise Stop(ErrorCode.INTERRUPTED)  # The next attempt starts from the beginning.

    def _progress(self, status: Mapping[str, Any]) -> None:
        received, total = status.get("downloaded_bytes") or 0, status.get("total_bytes")
        self._check_size(received, total)
        self._check_unchanged(total)
        self._received = received
        now = time.monotonic()
        if status.get("status") == "finished" or now - self._reported >= PROGRESS_SECONDS:
            self._reported = now
            self._output.send("progress", receivedBytes=received, totalBytes=total)


class _Silent:
    """yt-dlp's messages contain links and titles. What matters arrives as an exception."""

    def debug(self, _message: str) -> None:
        pass

    info = warning = error = debug


def _read_request() -> Any:
    received = b""
    while not received.endswith(b"\n"):
        chunk = os.read(0, 65536)
        if not chunk:
            os._exit(1)
        received += chunk
    return json.loads(received)


def _end_with_the_companion() -> None:
    """The companion keeps the pipe open for as long as it lives. This ends when it closes."""
    while os.read(0, 4096):
        pass
    os._exit(1)


def main() -> NoReturn:
    output = Output()
    retrieval = Retrieval(_read_request(), output)
    threading.Thread(target=_end_with_the_companion, daemon=True).start()
    try:
        retrieval.run()
    except (Stop, Refused) as stopped:
        output.send("failed", code=stopped.code, detail=str(stopped))
    except BaseException as error:
        kinds = " < ".join(type(cause).__name__ for cause in causes(error))
        output.send("failed", code=retrieval.code_for(error), detail=kinds[:200])
    # Not sys.exit(): the thread above still waits for input, which would hold up a normal exit.
    os._exit(0)


if __name__ == "__main__":
    main()
