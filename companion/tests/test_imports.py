"""Importing through the running service, the way the website does it."""

from __future__ import annotations

import contextlib
import logging
import socket
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

from media import FIXTURES, MediaServer, media_server
from support import Running, config_for, running
from transcriber_companion import imports
from transcriber_companion.config import WEBSITE_ORIGIN, Config
from transcriber_companion.tools import find_ffmpeg

SPEECH = (FIXTURES / "speech.mp3").read_bytes()
OTHER_ORIGIN = "https://other.example"


@pytest.fixture(scope="module")
def media() -> Iterator[MediaServer]:
    with media_server() as server:
        yield server


@pytest.fixture
def configured(tmp_path: Path, media: MediaServer) -> Callable[..., Config]:
    def configure(**changes: object) -> Config:
        return config_for(tmp_path, media_hosts=frozenset({media.host}), **changes)

    return configure


@pytest.fixture
def website(configured: Callable[..., Config]) -> Iterator[httpx.Client]:
    with running(configured()) as companion:
        yield companion.paired()


def ask(client: httpx.Client, import_id: str, url: str) -> httpx.Response:
    return client.put(f"/v1/imports/{import_id}", json={"url": url})


def wait_for(client: httpx.Client, import_id: str, *states: str) -> dict[str, Any]:
    """Asks for progress like the website does, until an import gets somewhere."""
    wanted = states or ("ready", "failed")
    for _ in range(600):
        status: dict[str, Any] = client.get(f"/v1/imports/{import_id}").raise_for_status().json()
        if status["state"] in wanted:
            return status
        assert status["state"] not in {"ready", "failed"}, status
        time.sleep(0.04)
    raise AssertionError(f"the import never became {' or '.join(wanted)}")


def folders(config: Config) -> list[Path]:
    return list((config.workspace / "imports").iterdir())


def error_of(response: httpx.Response) -> tuple[int, str]:
    return response.status_code, response.json()["error"]["code"]


def test_from_link_to_audio(website: httpx.Client, media: MediaServer) -> None:
    created = ask(website, "item-1", media.url("/media/speech.mp3"))
    assert created.status_code == 201
    assert created.json()["state"] in {"queued", "checking"}

    status = wait_for(website, "item-1")
    assert status["state"] == "ready"
    assert status["error"] is None
    assert status["progress"]["receivedBytes"] == len(SPEECH)
    assert status["progress"]["totalBytes"] == len(SPEECH)
    source = {"id": "media-file", "name": "Direct media link", "kind": "file"}
    assert status["metadata"]["source"] == source
    assert status["audio"]["bytes"] == len(SPEECH)
    assert status["audio"]["contentType"] == "audio/mpeg"
    assert status["audio"]["preparation"] == "original"

    audio = website.get("/v1/imports/item-1/audio")
    assert audio.status_code == 200
    assert audio.content == SPEECH
    assert audio.headers["content-type"] == "audio/mpeg"
    assert audio.headers["access-control-allow-origin"] == WEBSITE_ORIGIN
    assert audio.headers["cache-control"] == "no-store"

    assert website.delete("/v1/imports/item-1").status_code == 204
    assert error_of(website.get("/v1/imports/item-1")) == (404, "not-found")


def test_the_sound_of_a_video_is_all_that_is_offered(
    website: httpx.Client, media: MediaServer
) -> None:
    if find_ffmpeg() is None:
        pytest.skip("needs FFmpeg")
    ask(website, "video", media.url("/media/speech.mp4"))
    status = wait_for(website, "video")
    assert status["audio"]["preparation"] == "extracted"
    assert status["audio"]["durationSeconds"] == pytest.approx(11, abs=0.1)
    assert status["progress"]["preparedSeconds"] == pytest.approx(11, abs=0.1)
    audio = website.get("/v1/imports/video/audio").content
    assert len(audio) == status["audio"]["bytes"] < (FIXTURES / "speech.mp4").stat().st_size


@pytest.mark.security
def test_a_transfer_goes_on_when_others_connect(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    with running(configured()) as companion:
        website = companion.paired()
        ask(website, "long", media.url("/media/speech.mp3?repeat=300"))
        wait_for(website, "long")
        with (
            website.stream("GET", "/v1/imports/long/audio") as audio,
            contextlib.ExitStack() as unused,
        ):
            for _ in range(200):
                address = ("127.0.0.1", companion.notifier.port)
                unused.enter_context(socket.create_connection(address, timeout=10))
            assert audio.read() == SPEECH * 300


def test_audio_can_be_fetched_in_parts(website: httpx.Client, media: MediaServer) -> None:
    ask(website, "parts", media.url("/media/speech.mp3"))
    wait_for(website, "parts")
    path = "/v1/imports/parts/audio"
    whole = website.get(path)
    part = website.get(path, headers={"range": "bytes=1000-", "if-range": whole.headers["etag"]})
    assert part.status_code == 206
    assert part.headers["content-range"] == f"bytes 1000-{len(SPEECH) - 1}/{len(SPEECH)}"
    assert part.content == SPEECH[1000:]
    changed = website.get(path, headers={"range": "bytes=1000-", "if-range": '"another"'})
    assert (changed.status_code, changed.content) == (200, SPEECH)
    assert website.get(path, headers={"range": f"bytes={len(SPEECH)}-"}).status_code == 416
    several = website.get(path, headers={"range": "bytes=0-1,5-6"})
    assert error_of(several) == (400, "invalid-request")


def test_asking_again_finds_the_same_import(website: httpx.Client, media: MediaServer) -> None:
    link = media.url("/media/speech.mp3?asked=twice")
    assert ask(website, "same", link).status_code == 201
    assert ask(website, "same", link).status_code == 200
    wait_for(website, "same")
    again = ask(website, "same", link)
    assert (again.status_code, again.json()["state"]) == (200, "ready")
    # One request to find out what the link leads to, and one to download it.
    assert len(media.seen("/media/speech.mp3?asked=twice")) == 2


def test_another_link_replaces_the_import(website: httpx.Client, media: MediaServer) -> None:
    ask(website, "replaced", media.url("/slow/speech.wav?repeat=8&replaced=1"))
    wait_for(website, "replaced", "retrieving")
    replaced = ask(website, "replaced", media.url("/media/speech.mp3"))
    assert replaced.status_code == 201
    status = wait_for(website, "replaced")
    assert (status["state"], status["audio"]["bytes"]) == ("ready", len(SPEECH))


def test_cancelling_deletes_what_was_retrieved(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    config = configured()
    with running(config) as companion:
        website = companion.paired()
        ask(website, "cancelled", media.url("/slow/speech.wav?repeat=8&cancelled=1"))
        status = wait_for(website, "cancelled", "retrieving")
        assert status["progress"]["totalBytes"] is None or status["progress"]["totalBytes"] > 0
        assert error_of(website.get("/v1/imports/cancelled/audio")) == (409, "audio-not-ready")
        assert len(folders(config)) == 1
        assert website.delete("/v1/imports/cancelled").status_code == 204
        assert folders(config) == []
        assert error_of(website.delete("/v1/imports/cancelled")) == (404, "not-found")


def test_a_failed_import_says_why_and_frees_its_space(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    config = configured()
    with running(config) as companion:
        website = companion.paired()
        ask(website, "page", media.url("/page/talk"))
        ask(website, "gone", media.url("/status/404"))
        ask(website, "silent", media.url("/media/no-audio.mp4"))
        failed = wait_for(website, "page")
        assert failed["state"] == "failed"
        assert failed["audio"] is None
        assert failed["error"]["code"] == "not-media"
        assert failed["error"]["retryable"] is False
        assert wait_for(website, "gone")["error"]["code"] == "unavailable"
        if find_ffmpeg() is not None:
            assert wait_for(website, "silent")["error"]["code"] == "no-audio"
            kept = {file.name for folder in folders(config) for file in folder.iterdir()}
            assert kept == {"import.json"}


def test_imports_wait_their_turn_and_do_not_block_each_other(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    with running(configured(max_active=1)) as companion:
        website = companion.paired()
        ask(website, "stuck", media.url("/slow/speech.wav?repeat=8&stuck=1"))
        wait_for(website, "stuck", "retrieving")
        ask(website, "fails", media.url("/status/404"))
        ask(website, "works", media.url("/media/speech.mp3"))
        time.sleep(0.3)
        assert website.get("/v1/imports/works").json()["state"] == "queued"
        website.delete("/v1/imports/stuck")
        assert wait_for(website, "fails")["state"] == "failed"
        assert wait_for(website, "works")["state"] == "ready"


def test_an_interrupted_import_continues_after_a_restart(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    link = media.url("/slow/speech.wav?repeat=8&restarted=1")
    with running(configured()) as companion:
        website = companion.paired()
        ask(website, "finished", media.url("/media/speech.mp3"))
        wait_for(website, "finished")
        ask(website, "halfway", link)
        wait_for(website, "halfway", "retrieving")
        part = next(iter(companion.config.workspace.glob("imports/*/source.media.part")), None)
        while part is None or part.stat().st_size == 0:
            time.sleep(0.02)
            part = next(iter(companion.config.workspace.glob("imports/*/source.media.part")), None)

    with running(configured()) as companion:
        website = companion.paired()
        status = website.get("/v1/imports/halfway").json()
        assert status["state"] == "failed"
        assert status["error"]["code"] == "interrupted"
        assert status["error"]["retryable"] is True
        assert website.get("/v1/imports/finished/audio").content == SPEECH
        assert ask(website, "halfway", link).status_code == 200
        status = wait_for(website, "halfway")
        assert status["state"] == "ready"
        audio = website.get("/v1/imports/halfway/audio").content
        assert audio == (FIXTURES / "speech.wav").read_bytes() * 8
    assert "range" in media.seen("/slow/speech.wav?repeat=8&restarted=1")[-1]


def test_leftovers_of_a_crash_are_cleaned_up(configured: Callable[..., Config]) -> None:
    config = configured()
    with running(config) as companion:
        companion.paired()
    orphan = config.workspace / "imports" / ("0" * 32)
    orphan.mkdir()
    (orphan / "source.media").write_bytes(b"x" * 1000)
    damaged = config.workspace / "imports" / ("1" * 32)
    damaged.mkdir()
    (damaged / "import.json").write_text('{"origin": "https://elsewhere.example"}')
    with running(config):
        assert folders(config) == []


def test_imports_nobody_waits_for_any_more_are_stopped(
    configured: Callable[..., Config], media: MediaServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(imports, "SWEEP_SECONDS", 0.05)
    config = configured(retain_seconds=1, max_active=1)
    with running(config) as companion:
        website = companion.paired()
        ask(website, "abandoned", media.url("/slow/speech.wav?repeat=8&abandoned=1"))
        wait_for(website, "abandoned", "retrieving")
        for _ in range(100):
            if not folders(config):
                break
            time.sleep(0.05)
        assert folders(config) == []
        ask(website, "next", media.url("/media/speech.mp3"))
        assert wait_for(website, "next")["state"] == "ready"


def test_imports_nobody_fetches_expire(
    configured: Callable[..., Config], media: MediaServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(imports, "SWEEP_SECONDS", 0.05)
    config = configured(retain_seconds=0.6)
    with running(config) as companion:
        website = companion.paired()
        ask(website, "forgotten", media.url("/media/speech.mp3"))
        wait_for(website, "forgotten")
        for _ in range(100):
            if not folders(config):
                break
            time.sleep(0.05)
        assert folders(config) == []
        assert error_of(website.get("/v1/imports/forgotten")) == (404, "not-found")


def test_disconnecting_deletes_everything_the_website_imported(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    config = configured()
    with running(config) as companion:
        first, second = companion.paired(), companion.paired()
        ask(first, "mine", media.url("/media/speech.mp3"))
        wait_for(first, "mine")
        first.delete("/v1/session")
        # Another tab of the same website is still connected and may need it.
        assert second.get("/v1/imports/mine").status_code == 200
        second.delete("/v1/session")
        assert folders(config) == []


@pytest.mark.security
def test_websites_cannot_reach_each_others_imports(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    config = configured(origins=frozenset({WEBSITE_ORIGIN, OTHER_ORIGIN}))
    with running(config) as companion:
        website, other = companion.paired(), companion.paired(OTHER_ORIGIN)
        ask(website, "private", media.url("/media/speech.mp3"))
        wait_for(website, "private")
        for method, path in (("GET", ""), ("GET", "/audio"), ("DELETE", "")):
            refused = other.request(method, f"/v1/imports/private{path}")
            assert error_of(refused) == (404, "not-found")
        assert website.get("/v1/imports/private/audio").content == SPEECH


@pytest.mark.security
def test_every_import_endpoint_needs_a_session(companion: Running) -> None:
    stranger = companion.browser()
    for method, path in (
        ("GET", "/v1/imports/x"),
        ("PUT", "/v1/imports/x"),
        ("DELETE", "/v1/imports/x"),
        ("GET", "/v1/imports/x/audio"),
    ):
        link = {"url": "https://example.com/x.mp3"} if method == "PUT" else None
        assert error_of(stranger.request(method, path, json=link)) == (401, "not-paired")


@pytest.mark.security
@pytest.mark.parametrize(
    ("url", "code"),
    [
        ("file:///etc/passwd", "invalid-link"),
        ("javascript:alert(1)", "invalid-link"),
        ("https://user:password@example.com/x.mp3", "invalid-link"),
        ("http://example.com/x.mp3", "insecure-link"),
        ("https://127.0.0.1/x.mp3", "private-address"),
        ("https://router.local/x.mp3", "private-address"),
        ("https://archive.org/details/", "unsupported-source"),
    ],
)
def test_refused_links_never_become_imports(companion: Running, url: str, code: str) -> None:
    website = companion.paired()
    assert error_of(ask(website, "refused", url)) == (422, code)
    assert error_of(website.get("/v1/imports/refused")) == (404, "not-found")
    assert folders(companion.config) == []


@pytest.mark.security
@pytest.mark.parametrize("import_id", ["a.b", "a%20b", "%2e%2e", "x" * 101, "..%5cwindows", "ü"])
def test_identifiers_are_plain(companion: Running, import_id: str) -> None:
    website = companion.paired()
    refused = ask(website, import_id, "https://example.com/x.mp3")
    assert error_of(refused) == (400, "invalid-request")


@pytest.mark.security
def test_a_website_cannot_exhaust_the_companion(
    configured: Callable[..., Config], media: MediaServer
) -> None:
    config = configured(max_imports=2, max_active=1)
    with running(config) as companion:
        website = companion.paired()
        for number in range(2):
            link = media.url(f"/slow/speech.wav?repeat=8&many={number}")
            assert ask(website, f"many-{number}", link).status_code == 201
        refused = ask(website, "many-2", media.url("/media/speech.mp3"))
        assert error_of(refused) == (429, "too-many-imports")
        website.delete("/v1/imports/many-0")
        assert ask(website, "many-2", media.url("/media/speech.mp3")).status_code == 201


def test_a_full_disk_is_explained_before_and_during_an_import(
    configured: Callable[..., Config], media: MediaServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    limits = {"max_file_bytes": 60_000, "max_storage_bytes": 60_000}
    with running(configured(**limits)) as companion:
        website = companion.paired()
        ask(website, "large", media.url("/media/speech.mp3"))
        assert wait_for(website, "large")["error"]["code"] == "file-too-large"
    with running(configured(min_free_bytes=2**62)) as companion:
        website = companion.paired()
        refused = ask(website, "none", media.url("/media/speech.mp3"))
        assert error_of(refused) == (507, "storage-full")
    with running(configured()) as companion:
        website = companion.paired()
        monkeypatch.setattr(imports, "SPACE_CHECK_SECONDS", 0)
        monkeypatch.setattr(
            "transcriber_companion.workspace.Workspace.free_bytes",
            lambda self: 10**9 if self.used_bytes() < 1000 else 0,
        )
        ask(website, "filling", media.url("/media/speech.wav?repeat=8"))
        failed = wait_for(website, "filling")
        assert failed["error"]["code"] == "storage-full"
        assert failed["error"]["retryable"] is True


@pytest.mark.security
def test_links_and_titles_are_neither_logged_nor_stored(
    configured: Callable[..., Config], media: MediaServer, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    config = configured()
    with running(config) as companion:
        website = companion.paired()
        ask(website, "good", media.url("/media/speech.mp3?token=CANARY"))
        ask(website, "bad", media.url("/status/403?token=CANARY"))
        ask(website, "worse", media.url("/page/CANARY"))
        for import_id in ("good", "bad", "worse"):
            assert "CANARY" not in str(wait_for(website, import_id))
        for file in config.workspace.rglob("*"):
            assert "CANARY" not in file.name
            assert file.is_dir() or file.name == "lock" or b"CANARY" not in file.read_bytes()
        code = companion.notifier.codes[-1][1]
        token = website.headers["authorization"].removeprefix("Bearer ")
    assert "Retrieval failed" in caplog.text
    for secret in ("CANARY", code, token):
        assert secret not in caplog.text
