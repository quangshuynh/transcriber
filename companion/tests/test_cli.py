"""The commands that work without a browser: ``fetch`` and ``clean``."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from media import FIXTURES, MediaServer, media_server
from transcriber_companion import cli, fetching
from transcriber_companion.workspace import Workspace

SPEECH = (FIXTURES / "speech.mp3").read_bytes()


@pytest.fixture(scope="module")
def media() -> Iterator[MediaServer]:
    with media_server() as server:
        yield server


@pytest.fixture(autouse=True)
def quiet(monkeypatch: pytest.MonkeyPatch) -> None:
    """Logging is set up once per process, which would outlast the test."""
    monkeypatch.setattr(cli, "configure_logging", lambda *_: None)


def fetch(folder: Path, media: MediaServer, *arguments: str) -> int:
    host = f"127.0.0.1:{media.server_port}"
    return cli.main(
        [
            *("fetch", *arguments, "--workspace", str(folder / "workspace")),
            *("--dev-media-host", host, "--allow-elevated"),
        ]
    )


def leftovers(folder: Path) -> list[Path]:
    return list((folder / "workspace" / "imports").iterdir())


def test_fetch_saves_the_audio_and_cleans_up(
    tmp_path: Path, media: MediaServer, capsys: pytest.CaptureFixture[str]
) -> None:
    link = media.url("/media/speech.mp3")
    assert fetch(tmp_path, media, link, "--output", str(tmp_path / "talk")) == 0
    assert (tmp_path / "talk.mp3").read_bytes() == SPEECH
    assert leftovers(tmp_path) == []
    output = capsys.readouterr().out
    assert "Checking the link..." in output
    assert "talk.mp3 (88.6 KB)" in output


def test_fetch_says_at_once_what_it_does(
    tmp_path: Path,
    media: MediaServer,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Usually longer than the import takes: it is over before anyone looks how far it is.
    monkeypatch.setattr(fetching, "POLL_SECONDS", 3)
    link = media.url("/media/speech.mp3")
    assert fetch(tmp_path, media, link, "--output", str(tmp_path / "talk")) == 0
    assert capsys.readouterr().out.startswith("Checking the link...\n")


def test_fetch_never_replaces_a_file(tmp_path: Path, media: MediaServer) -> None:
    mine = tmp_path / "talk.mp3"
    mine.write_text("mine")
    link = media.url("/media/speech.mp3")
    assert fetch(tmp_path, media, link, "--output", str(mine)) == 0
    assert mine.read_text() == "mine"
    assert (tmp_path / "talk (2).mp3").read_bytes() == SPEECH


def test_fetch_works_across_drives(
    tmp_path: Path, media: MediaServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse(_self: Path, _target: Path) -> None:
        raise OSError(18, "Invalid cross-device link")

    monkeypatch.setattr(Path, "hardlink_to", refuse)
    link = media.url("/media/speech.mp3")
    assert fetch(tmp_path, media, link, "--output", str(tmp_path / "copy.mp3")) == 0
    assert (tmp_path / "copy.mp3").read_bytes() == SPEECH


def test_fetch_asks_for_a_link_that_was_left_out(
    tmp_path: Path, media: MediaServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    link = media.url("/media/speech.mp3?a=1&b=2")
    monkeypatch.setattr("builtins.input", lambda _question: f" {link} ")
    assert fetch(tmp_path, media, "--output", str(tmp_path / "asked")) == 0
    assert (tmp_path / "asked.mp3").exists()


@pytest.mark.parametrize(
    ("link", "message"),
    [
        ("/status/404", "not available, or no longer exists"),
        ("/page/talk", "does not lead to audio or video"),
    ],
)
def test_fetch_explains_failures(
    tmp_path: Path,
    media: MediaServer,
    capsys: pytest.CaptureFixture[str],
    link: str,
    message: str,
) -> None:
    assert fetch(tmp_path, media, media.url(link), "--output", str(tmp_path / "x")) == 2
    assert message in capsys.readouterr().err
    assert leftovers(tmp_path) == []


def test_fetch_needs_a_folder_that_exists(
    tmp_path: Path, media: MediaServer, capsys: pytest.CaptureFixture[str]
) -> None:
    missing = tmp_path / "missing" / "talk"
    link = media.url("/media/speech.mp3?never=requested")
    assert fetch(tmp_path, media, link, "--output", str(missing)) == 2
    assert "does not exist" in capsys.readouterr().err
    assert media.seen("/media/speech.mp3?never=requested") == []


def test_clean_deletes_temporary_files_only(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = tmp_path / "workspace"
    assert cli.main(["clean", "--workspace", str(root)]) == 0
    assert "no temporary files" in capsys.readouterr().out
    assert not root.exists()

    workspace = Workspace(root, max_bytes=10**6, min_free_bytes=0)
    workspace.open()
    (workspace.create().path / "source.media").write_bytes(b"x" * 5000)
    (root / "notes.txt").write_text("mine")
    assert cli.main(["clean", "--workspace", str(root)]) == 2
    assert "already using this workspace" in capsys.readouterr().err
    workspace.close()

    assert cli.main(["clean", "--workspace", str(root)]) == 0
    assert "Deleted 5.0 KB" in capsys.readouterr().out
    assert leftovers(tmp_path) == []
    assert (root / "notes.txt").read_text() == "mine"
