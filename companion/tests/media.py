"""A media server that can misbehave in every way a real one might."""

from __future__ import annotations

import contextlib
import re
import threading
import zlib
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

FIXTURES = Path(__file__).parents[2] / "tests" / "fixtures" / "media"
"""Speech from the public domain, shared with the website's own tests."""


class MediaServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _Handler)
        self.requests: list[tuple[str, dict[str, str]]] = []
        self.release = threading.Event()
        """Lets the slow routes finish."""

    @property
    def host(self) -> tuple[str, int]:
        return "127.0.0.1", self.server_port

    def url(self, path: str) -> str:
        return f"http://127.0.0.1:{self.server_port}{path}"

    def seen(self, path: str) -> list[dict[str, str]]:
        return [headers for requested, headers in self.requests if requested.startswith(path)]


class _Handler(BaseHTTPRequestHandler):
    server: MediaServer
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        pass

    def do_GET(self) -> None:
        self.server.requests.append((self.path, {k.lower(): v for k, v in self.headers.items()}))
        parts = urlsplit(self.path)
        _, route, *rest = parts.path.split("/")
        with contextlib.suppress(ConnectionError):
            getattr(self, f"_{route}", self._missing)(rest, parse_qs(parts.query))

    def _answer(self, status: int, body: bytes, kind: str, **headers: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(body)

    def _missing(self, _rest: list[str], _query: object) -> None:
        self._answer(404, b"nothing here", "text/plain")

    def _status(self, rest: list[str], _query: object) -> None:
        self._answer(int(rest[0]), b"refused", "text/plain")

    def _page(self, _rest: list[str], _query: object) -> None:
        page = b"<!doctype html><title>Talk</title><video src='/media/speech.mp4'></video>"
        self._answer(200, page, "text/html; charset=utf-8")

    def _playlist(self, _rest: list[str], _query: object) -> None:
        self._answer(200, b"#EXTM3U\n#EXTINF:5,\nfile:///etc/passwd\n", "application/x-mpegurl")

    def _redirect(self, _rest: list[str], query: dict[str, list[str]]) -> None:
        self.send_response(302)
        self.send_header("Location", query["to"][0])
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _loop(self, _rest: list[str], _query: object) -> None:
        self._redirect([], {"to": [self.path]})

    def _media(self, rest: list[str], query: dict[str, list[str]]) -> None:
        """A well-behaved server: sizes, ranges, and the right content type."""
        data = self._recording(rest, query)
        kinds = {".mp3": "audio/mpeg", ".mp4": "video/mp4", ".avi": "video/x-msvideo"}
        kind = kinds.get(Path(rest[0]).suffix, "application/octet-stream")
        if found := re.fullmatch(r"bytes=(\d+)-", self.headers.get("Range", "")):
            start = int(found[1])
            span = f"bytes {start}-{len(data) - 1}/{len(data)}"
            self._answer(206, data[start:], kind, Content_Range=span)
            return
        self._answer(200, data, kind, Accept_Ranges="bytes")

    def _large(self, rest: list[str], _query: object) -> None:
        """Announces a size far beyond any limit, and starts sending."""
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", rest[0])
        self.end_headers()
        self.wfile.write(b"\0" * 4096)
        self.server.release.wait(20)

    def _endless(self, _rest: list[str], _query: object) -> None:
        """Never says how much is coming, and never stops."""
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        block = b"10000\r\n" + b"\0" * 0x10000 + b"\r\n"
        while not self.server.release.is_set():
            self.wfile.write(block)

    def _bomb(self, _rest: list[str], _query: object) -> None:
        """Four megabytes that unpack to four gigabytes, for software that unpacks in memory."""
        packer = zlib.compressobj(9, zlib.DEFLATED, -zlib.MAX_WBITS)
        # A full flush makes the packed block independent, so it can simply be repeated.
        block = packer.compress(b"\0" * 16 * 1024**2) + packer.flush(zlib.Z_FULL_FLUSH)
        self._answer(200, block * 256 + packer.flush(), "audio/mpeg", Content_Encoding="deflate")

    def _slow(self, rest: list[str], query: dict[str, list[str]]) -> None:
        """Sends half, then nothing until released. Continues properly when asked to."""
        if "Range" in self.headers:
            self._media(rest, query)
            return
        data = self._start(rest, query)
        self.wfile.write(data[: len(data) // 2])
        self.server.release.wait(30)
        self.wfile.write(data[len(data) // 2 :])

    def _broken(self, rest: list[str], query: dict[str, list[str]]) -> None:
        """Drops the connection halfway, as often as asked, then behaves."""
        breaks = int(query.get("times", ["1"])[0])
        # The first request only finds out what the link leads to. The ones after it download.
        if not 1 < len(self.server.seen(self.path)) <= 1 + breaks:
            self._media(rest, query)
            return
        data = self._start(rest, query)
        self.wfile.write(data[: len(data) // 2])
        self.close_connection = True

    @staticmethod
    def _recording(rest: list[str], query: dict[str, list[str]]) -> bytes:
        """One of the fixtures, ``?repeat=`` times over when a test needs something larger."""
        return (FIXTURES / rest[0]).read_bytes() * int(query.get("repeat", ["1"])[0])

    def _start(self, rest: list[str], query: dict[str, list[str]]) -> bytes:
        """Announces all of a recording and returns it for the route to send as it likes."""
        data = self._recording(rest, query)
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        return data


@contextlib.contextmanager
def media_server() -> Iterator[MediaServer]:
    server = MediaServer()
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
    thread.start()
    try:
        yield server
    finally:
        server.release.set()
        server.shutdown()
        thread.join()
        server.server_close()
