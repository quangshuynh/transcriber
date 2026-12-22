"""The real websites, contacted for real. Not part of a normal run: ``pytest -m live``.

Both recordings are in the public domain. Run these after updating yt-dlp: they are what tells
whether the supported websites still work.
"""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.protocol import Progress
from transcriber_companion.retrieval import Found, retrieve
from transcriber_companion.sources import parse_link
from transcriber_companion.workspace import ImportFolder

pytestmark = pytest.mark.live


def bring(folder: Path, url: str) -> tuple[Path, Found, list[Progress]]:
    found: list[Found] = []
    progress: list[Progress] = []
    file = asyncio.run(
        retrieve(
            parse_link(url),
            ImportFolder(folder),
            max_bytes=50 * 1024**2,
            free_bytes=100 * 1024**2,
            media_hosts=frozenset(),
            on_found=found.append,
            on_progress=progress.append,
        )
    )
    assert progress[-1].received_bytes == file.stat().st_size
    return file, found[0], progress


def test_wikimedia_commons(tmp_path: Path) -> None:
    file, found, _ = bring(tmp_path, "https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg")
    assert file.read_bytes().startswith(b"OggS")
    assert file.stat().st_size == 53_227  # The original upload, not one of the copies.
    assert found.title == "Kennedy berliner"
    assert found.duration_seconds == pytest.approx(14.6, abs=0.5)


def test_internet_archive(tmp_path: Path) -> None:
    page = "https://archive.org/details/FranklinDelanoRooseveltDayOfInfamySpeech"
    file, found, progress = bring(tmp_path, page)
    assert file.read_bytes()[:3] in {b"ID3", b"\xff\xfb\x90", b"\xff\xfb\x92"}
    assert found.title is not None
    assert "Infamy" in found.title
    assert found.creator is None or "@" not in found.creator
    assert found.total_bytes == file.stat().st_size
    assert len(progress) > 2


@pytest.mark.parametrize(
    ("url", "code"),
    [
        ("https://archive.org/details/this-item-does-not-exist-0f3a9c", ErrorCode.UNAVAILABLE),
        ("https://commons.wikimedia.org/wiki/File:Example.jpg", ErrorCode.NOT_MEDIA),
        ("https://commons.wikimedia.org/wiki/Main_Page", ErrorCode.NOT_MEDIA),
    ],
)
def test_pages_without_a_recording(tmp_path: Path, url: str, code: ErrorCode) -> None:
    with pytest.raises(CompanionError) as refused:
        bring(tmp_path, url)
    assert refused.value.code is code
