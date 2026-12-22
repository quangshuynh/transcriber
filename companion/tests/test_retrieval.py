"""Retrieving for real: a child process, yt-dlp, and a server that may misbehave."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
import subprocess
import sys
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Any

import pytest

from media import FIXTURES, MediaServer, media_server
from transcriber_companion import processes, retrieval
from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.guard import Guard, Refused
from transcriber_companion.protocol import Progress
from transcriber_companion.retrieval import Found
from transcriber_companion.retrieval_worker import (
    LARGE,
    PART,
    SOURCE,
    STATE,
    Stop,
    choose_file,
    clean_text,
    creator_of,
)
from transcriber_companion.sources import parse_link
from transcriber_companion.workspace import ImportFolder

SPEECH = (FIXTURES / "speech.mp3").read_bytes()


@pytest.fixture(scope="module")
def media() -> Iterator[MediaServer]:
    with media_server() as server:
        yield server


class Import:
    """One import, with what was reported along the way."""

    def __init__(self, folder: Path, media: MediaServer) -> None:
        self.folder = ImportFolder(folder)
        self.media = media
        self.found: list[Found] = []
        self.progress: list[Progress] = []

    async def retrieve(self, url: str, max_bytes: int = 10**7, free_bytes: int = 10**9) -> Path:
        hosts = frozenset({self.media.host})
        return await retrieval.retrieve(
            parse_link(url, hosts),
            self.folder,
            max_bytes=max_bytes,
            free_bytes=free_bytes,
            media_hosts=hosts,
            on_found=self.found.append,
            on_progress=self.progress.append,
        )

    def run(self, path: str, **limits: int) -> Path:
        return asyncio.run(self.retrieve(self.media.url(path), **limits))

    def refusal(self, path: str, **limits: int) -> ErrorCode:
        with pytest.raises(CompanionError) as refused:
            self.run(path, **limits)
        return refused.value.code


@pytest.fixture
def one(tmp_path: Path, media: MediaServer) -> Import:
    return Import(tmp_path, media)


def start_with(change: str) -> list[str]:
    """The command of the retrieval process, which first changes something about its world."""
    main = "from transcriber_companion.retrieval_worker import main\nmain()\n"
    python = retrieval._command()
    return [*python[: python.index("-m")], "-c", change + main]


def refusals(parent: Path, media: MediaServer, paths: Iterable[str]) -> dict[str, ErrorCode | str]:
    """Tries many links at once, and says how each was refused."""
    several = asyncio.Semaphore(6)

    async def attempt(number: int, path: str) -> ErrorCode | str:
        folder = parent / str(number)
        folder.mkdir()
        async with several:
            try:
                await Import(folder, media).retrieve(media.url(path))
            except CompanionError as error:
                assert list(folder.glob("source.media*")) == []
                return error.code
        return "retrieved"

    async def every() -> dict[str, ErrorCode | str]:
        wanted = list(paths)
        codes = await asyncio.gather(*(attempt(*pair) for pair in enumerate(wanted)))
        return dict(zip(wanted, codes, strict=True))

    return asyncio.run(every())


def test_a_direct_link_arrives_complete_and_unchanged(one: Import) -> None:
    file = one.run("/media/speech.mp3")
    assert file == one.folder.path / SOURCE
    assert file.read_bytes() == SPEECH
    assert not (one.folder.path / PART).exists()
    assert len(one.found) == 1
    assert one.found[0].title is None  # The website names files by their link, better than this.
    last = one.progress[-1]
    assert (last.received_bytes, last.total_bytes) == (len(SPEECH), len(SPEECH))
    received = [step.received_bytes for step in one.progress]
    assert received == sorted(received)


def test_requests_are_honest_and_carry_nothing_personal(one: Import) -> None:
    one.run("/media/speech.mp3?check=headers")
    for headers in one.media.seen("/media/speech.mp3?check=headers"):
        assert re.fullmatch(
            r"Transcriber-Companion/[\d.]+ \(https://github\.com/quangshuynh/transcriber\) "
            r"yt-dlp/[\d.]+",
            headers["user-agent"],
        )
        assert not {"cookie", "authorization", "referer", "x-forwarded-for"} & headers.keys()


@pytest.mark.security
def test_it_never_pretends_to_be_elsewhere(one: Import, monkeypatch: pytest.MonkeyPatch) -> None:
    """For websites limited to some countries, yt-dlp would make up an address in one of them."""
    command = start_with(
        "from yt_dlp.extractor.generic import GenericIE\nGenericIE._GEO_COUNTRIES = ['US']\n"
    )
    monkeypatch.setattr(retrieval, "_command", lambda: command)
    one.run("/media/speech.mp3?check=region")
    requests = one.media.seen("/media/speech.mp3?check=region")
    assert requests
    assert not any("x-forwarded-for" in headers for headers in requests)


def test_files_without_a_type_are_retrieved_too(one: Import) -> None:
    assert one.run("/media/speech.ogg").stat().st_size == (FIXTURES / "speech.ogg").stat().st_size


def test_a_dropped_connection_is_continued(one: Import) -> None:
    assert one.run("/broken/speech.mp3").read_bytes() == SPEECH
    requests = one.media.seen("/broken/speech.mp3")
    assert requests[-1]["range"] == f"bytes={len(SPEECH) // 2}-"


def test_a_cancelled_download_ends_its_process_and_can_be_continued(
    one: Import, monkeypatch: pytest.MonkeyPatch
) -> None:
    started: list[asyncio.subprocess.Process] = []
    original = processes.confined_process

    @contextlib.asynccontextmanager
    async def watched(*args: Any, **options: Any) -> Any:
        async with original(*args, **options) as process:
            started.append(process)
            yield process

    monkeypatch.setattr(retrieval, "confined_process", watched)
    recording, part = (FIXTURES / "speech.wav").read_bytes() * 8, one.folder.path / PART
    link = "/slow/speech.wav?repeat=8"  # Large enough to reach the disk before it stops.

    async def cancel_halfway() -> None:
        task = asyncio.create_task(one.retrieve(one.media.url(link)))
        while not part.exists() or part.stat().st_size == 0:
            assert not task.done()
            await asyncio.sleep(0.02)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel_halfway())
    assert started[0].returncode is not None
    kept = part.stat().st_size

    assert one.run(link).read_bytes() == recording
    assert one.media.seen(link)[-1]["range"] == f"bytes={kept}-"


def test_a_partial_file_of_something_else_is_not_continued(one: Import) -> None:
    (one.folder.path / PART).write_bytes(b"\xff" * 1000)
    assert one.run("/media/speech.mp3?partial=1").read_bytes() == SPEECH


def test_a_file_that_was_replaced_is_retrieved_from_the_start(one: Import) -> None:
    """Joining the old beginning to the new end would give a file that never existed."""
    link = "/media/speech.mp3?replaced=1"
    state = {"file": hashlib.sha256(one.media.url(link).encode()).hexdigest(), "bytes": 5000}
    (one.folder.path / STATE).write_text(json.dumps(state), encoding="utf-8")
    (one.folder.path / PART).write_bytes(b"\xff" * 1000)
    assert one.refusal(link) is ErrorCode.INTERRUPTED
    assert one.run(link).read_bytes() == SPEECH


def test_unavailable_media_is_explained(tmp_path: Path, media: MediaServer) -> None:
    expected = {
        "/status/401": ErrorCode.SIGN_IN_REQUIRED,
        "/status/403": ErrorCode.ACCESS_DENIED,
        "/status/451": ErrorCode.ACCESS_DENIED,
        "/status/404": ErrorCode.UNAVAILABLE,
        "/status/410": ErrorCode.UNAVAILABLE,
        "/status/429": ErrorCode.RETRIEVAL_FAILED,
        "/status/500": ErrorCode.RETRIEVAL_FAILED,
        "/page/talk": ErrorCode.NOT_MEDIA,
        "/playlist/live.m3u8": ErrorCode.NOT_MEDIA,
        "/loop": ErrorCode.RETRIEVAL_FAILED,
    }
    assert refusals(tmp_path, media, expected) == expected


@pytest.mark.security
def test_redirects_cannot_reach_private_networks(tmp_path: Path, media: MediaServer) -> None:
    targets = {
        "http://127.0.0.1:9/x.mp3": ErrorCode.INSECURE_LINK,
        "http://example.com/x.mp3": ErrorCode.INSECURE_LINK,
        "ftp://127.0.0.1/x.mp3": ErrorCode.INSECURE_LINK,
        "file:///etc/passwd": ErrorCode.RETRIEVAL_FAILED,
        "https://127.0.0.1:9/x.mp3": ErrorCode.PRIVATE_ADDRESS,
        "https://localhost:9/x.mp3": ErrorCode.PRIVATE_ADDRESS,
        "https://[::1]:9/x.mp3": ErrorCode.PRIVATE_ADDRESS,
        "https://[::ffff:127.0.0.1]:9/x.mp3": ErrorCode.PRIVATE_ADDRESS,
        "https://169.254.169.254/latest/meta-data": ErrorCode.PRIVATE_ADDRESS,
        "https://192.168.0.1/admin": ErrorCode.PRIVATE_ADDRESS,
        # 127.0.0.1 written as one number, which not every system understands.
        "https://2130706433:9/x.mp3": {ErrorCode.PRIVATE_ADDRESS, ErrorCode.UNREACHABLE},
    }
    results = refusals(tmp_path, media, [f"/redirect?to={target}" for target in targets])
    for target, expected in targets.items():
        allowed = expected if isinstance(expected, set) else {expected}
        assert results[f"/redirect?to={target}"] in allowed, target


def test_redirects_between_allowed_places_are_followed(one: Import) -> None:
    target = one.media.url("/media/speech.mp3?after=redirect")
    assert one.run(f"/redirect?to={target}").read_bytes() == SPEECH


@pytest.mark.security
def test_limits_are_enforced_before_and_during_the_download(one: Import) -> None:
    part = one.folder.path / PART
    assert one.refusal("/large/99999999999") is ErrorCode.FILE_TOO_LARGE
    assert not part.exists() or part.stat().st_size <= 4096
    assert one.refusal("/endless", max_bytes=3_000_000) is ErrorCode.FILE_TOO_LARGE
    assert part.stat().st_size < 3_000_000 + 8 * 1024**2
    assert one.refusal("/media/speech.mp3", free_bytes=1000) is ErrorCode.STORAGE_FULL


@pytest.mark.security
def test_a_decompression_bomb_is_defused(one: Import, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(processes, "MEMORY_BYTES", 1024**3)
    assert one.refusal("/bomb") in {ErrorCode.RETRIEVAL_FAILED, ErrorCode.INTERNAL}


@pytest.mark.parametrize(
    ("script", "code"),
    [
        ("pass", ErrorCode.INTERNAL),
        ("print('not json')", ErrorCode.INTERNAL),
        ('print(\'{"event": "finished", "file": "/etc/passwd"}\')', ErrorCode.INTERNAL),
        ('print(\'{"event": "finished"}\')', ErrorCode.INTERNAL),  # Without a file.
        ("print('x' * 200_000)", ErrorCode.INTERNAL),
    ],
)
def test_nothing_the_process_says_is_taken_on_trust(
    one: Import, monkeypatch: pytest.MonkeyPatch, script: str, code: ErrorCode
) -> None:
    monkeypatch.setattr(retrieval, "_command", lambda: [sys.executable, "-c", script])
    assert one.refusal("/media/speech.mp3") is code


@pytest.mark.skipif(sys.platform != "win32", reason="Only Windows is asked for its version.")
def test_a_busy_windows_does_not_get_in_the_way(
    one: Import, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Python then runs a system command instead, which the guard must not mistake for yt-dlp's."""
    command = start_with(
        "import platform\ndef too_busy(*_):\n    raise OSError\nplatform._wmi_query = too_busy\n"
    )
    monkeypatch.setattr(retrieval, "_command", lambda: command)
    assert one.run("/media/speech.mp3").read_bytes() == SPEECH


def test_a_silent_process_is_given_up_on(one: Import, monkeypatch: pytest.MonkeyPatch) -> None:
    command = [sys.executable, "-c", "import time; time.sleep(60)"]
    monkeypatch.setattr(retrieval, "_command", lambda: command)
    monkeypatch.setattr(retrieval, "CHECK_SECONDS", 0.5)
    assert one.refusal("/media/speech.mp3") is ErrorCode.UNREACHABLE


def test_the_process_ends_with_the_companion(tmp_path: Path, media: MediaServer) -> None:
    request = {
        "url": media.url("/slow/speech.mp3?orphan=1"),
        "extractor": "generic",
        "maxBytes": 10**7,
        "freeBytes": 10**7,
        "mediaHosts": [media.host],
    }
    process = subprocess.Popen(
        retrieval._command(), cwd=tmp_path, stdin=subprocess.PIPE, stdout=subprocess.PIPE
    )
    assert process.stdin is not None
    assert process.stdout is not None
    process.stdin.write(json.dumps(request).encode() + b"\n")
    process.stdin.flush()
    assert json.loads(process.stdout.readline())["event"] == "found"
    process.stdin.close()  # What the system does when the companion crashes.
    assert process.wait(timeout=10) == 1
    process.stdout.close()


# What the guard allows, asked directly. It cannot be uninstalled, so it is never installed here.


@pytest.fixture
def guard(tmp_path: Path) -> Guard:
    return Guard(tmp_path, frozenset({("127.0.0.1", 4321)}))


@pytest.mark.security
def test_the_guard_allows_what_a_retrieval_needs(guard: Guard, tmp_path: Path) -> None:
    guard.check("urllib.Request", ("https://media.example.com/x.mp3", None, {}, "GET"))
    guard.check("urllib.Request", ("http://127.0.0.1:4321/x.mp3", None, {}, "GET"))
    guard.check("socket.connect", (None, ("93.184.215.14", 443)))
    guard.check("socket.connect", (None, ("2606:4700::1111", 443, 0, 0)))
    guard.check("socket.connect", (None, ("127.0.0.1", 4321)))
    guard.check("open", (str(tmp_path / PART), "ab", 0))
    guard.check("open", (__file__, "rb", os.O_RDONLY))
    guard.check("open", (5, "wb", 0))
    guard.check("os.rename", (str(tmp_path / PART), str(tmp_path / SOURCE), -1, -1))
    guard.check("import", ("json", None, None, None, None))


@pytest.mark.security
@pytest.mark.parametrize(
    ("event", "arguments"),
    [
        ("socket.connect", (None, ("127.0.0.1", 4322))),
        ("socket.connect", (None, ("10.0.0.1", 443))),
        ("socket.connect", (None, ("media.example.com", 443))),  # Not resolved: cannot be judged.
        ("socket.connect", (None, "/var/run/docker.sock")),
        ("socket.connect", (None, b"\0abstract")),
        ("socket.bind", (None, ("0.0.0.0", 80))),
        ("socket.sendto", (None, ("8.8.8.8", 53))),
        ("urllib.Request", ("http://media.example.com/x.mp3", None, {}, "GET")),
        ("urllib.Request", ("http://127.0.0.1:9/x.mp3", None, {}, "GET")),
        ("urllib.Request", ("file:///etc/passwd", None, {}, "GET")),
        ("urllib.Request", ("data:text/plain,x", None, {}, "GET")),
        ("subprocess.Popen", ("ffmpeg", [], None, None)),
        ("os.system", ("calc",)),
        ("os.startfile", ("x.exe", "open")),
        ("open", ("{home}/.bashrc", "a", 0)),
        ("open", ("{folder}/../escaped", "w", 0)),
        ("open", ("{folder}/deeper/file", "w", 0)),
        ("open", ("{home}/x", None, os.O_CREAT | os.O_WRONLY)),
        ("os.remove", ("{home}/x", -1)),
        ("os.rename", ("{folder}/a", "{home}/a", -1, -1)),
        ("os.symlink", ("{home}", "{folder}/link", -1)),
    ],
)
def test_the_guard_refuses_everything_else(
    guard: Guard, tmp_path: Path, event: str, arguments: tuple[object, ...]
) -> None:
    places = {"home": Path.home(), "folder": tmp_path}
    filled = tuple(a.format(**places) if isinstance(a, str) else a for a in arguments)
    with pytest.raises(Refused):
        guard.check(event, filled)


# Choosing among the files a page offers, listed from worst to best like yt-dlp does.


def offer(ext: str, size: int | None = None, **more: object) -> dict[str, object]:
    return {"ext": ext, "filesize": size, "protocol": "https", **more}


@pytest.mark.parametrize(
    ("offered", "expected"),
    [
        # An archive item: copies first, the original last.
        ([offer("ogg", 6), offer("mp3", 4), offer("mp3", 8)], 2),
        ([offer("mp3", 8), offer("wav", 60)], 1),
        # Audio over video, however good the video is.
        ([offer("mp3", 5), offer("mp4", 500, height=1080)], 0),
        ([offer("webm", 9, vcodec="none"), offer("webm", 1, vcodec="vp9")], 0),
        # A format the browser can decode over one it cannot.
        ([offer("mp3", 5), offer("shn", 50)], 0),
        ([offer("shn", 50)], 0),
        # A smaller copy over a very large original.
        ([offer("mp3", 90), offer("flac", LARGE + 1)], 0),
        ([offer("flac", LARGE + 1)], 0),
        # Only video: the smallest whose size is known.
        ([offer("mp4", 90), offer("mp4", 40), offer("mp4", 900)], 1),
        ([offer("mp4"), offer("mp4", 40)], 1),
        # Silent copies and streams are not candidates.
        ([offer("mp4", 90), offer("mp4", 10, acodec="none")], 0),
        ([offer("mp4", 90), offer("mp3", 1) | {"protocol": "m3u8_native"}], 0),
    ],
)
def test_choosing_a_file(offered: list[dict[str, object]], expected: int) -> None:
    assert choose_file(offered, 10**10) is offered[expected]


@pytest.mark.parametrize(
    ("offered", "code"),
    [
        ([], ErrorCode.UNAVAILABLE),
        ([offer("mp4") | {"protocol": "m3u8_native"}], ErrorCode.UNAVAILABLE),
        ([offer("jpg", 500), offer("pdf", 500)], ErrorCode.NOT_MEDIA),
        ([offer("mp4", acodec="none")], ErrorCode.NO_AUDIO),
        ([offer("mp3", 2000)], ErrorCode.FILE_TOO_LARGE),
    ],
)
def test_nothing_to_choose(offered: list[dict[str, object]], code: ErrorCode) -> None:
    with pytest.raises(Stop) as stopped:
        choose_file(offered, 1000)
    assert stopped.value.code is code


def test_titles_become_one_plain_line() -> None:
    assert clean_text(" Day of\r\n\tInfamy\x00\x1b[31m ") == "Day of Infamy [31m"
    assert clean_text("safe\u202egnp.exe") == "safe gnp.exe"
    joined = "\U0001f469\u200d\U0001f680 \u0646\u200c\u062e"  # An astronaut, and Persian.
    assert clean_text(joined) == joined
    assert clean_text("x" * 1000) == "x" * 300
    for nothing in (None, "", " \n ", 5, ["a"]):
        assert clean_text(nothing) is None


def test_email_addresses_are_not_names() -> None:
    assert creator_of({"creators": ["Franklin D. Roosevelt"], "uploader": "x"}) == (
        "Franklin D. Roosevelt"
    )
    assert creator_of({"creators": ["A", "B", "C", "D"]}) == "A, B, C"
    assert creator_of({"uploader": "someone@archive.org"}) is None
    assert creator_of({"creators": ["Jane <jane@example.org>"], "uploader": "x"}) is None
    assert creator_of({"uploader": "ZDF Terra X"}) == "ZDF Terra X"
    assert creator_of({}) is None
