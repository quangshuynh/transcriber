"""Finding FFmpeg, and nothing that merely has its name."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

from transcriber_companion.tools import find_ffmpeg


def plant(folder: Path) -> None:
    """Programs that answer like FFmpeg does."""
    for name in ("ffmpeg", "ffprobe"):
        if sys.platform == "win32":
            (folder / f"{name}.bat").write_text(f"@echo {name} version planted\n")
        else:
            program = folder / name
            program.write_text(f"#!/bin/sh\necho {name} version planted\n")
            program.chmod(0o755)


@pytest.mark.security
@pytest.mark.parametrize("path", [".", os.pathsep])
def test_programs_in_the_current_folder_are_not_used(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, path: str
) -> None:
    """It may be full of downloads, and Windows prefers it to the PATH unless told otherwise."""
    plant(tmp_path)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PATH", path)
    monkeypatch.delenv("NoDefaultCurrentDirectoryInExePath", raising=False)
    assert find_ffmpeg() is None


def test_a_chosen_ffmpeg_is_found_from_every_folder(monkeypatch: pytest.MonkeyPatch) -> None:
    """Programs are started in the folder of an import, where a relative path leads nowhere."""
    installed = find_ffmpeg()
    if installed is None:
        pytest.skip("needs FFmpeg")
    ffmpeg = Path(installed.ffmpeg)
    monkeypatch.chdir(ffmpeg.parent)
    chosen = find_ffmpeg(f".{os.sep}{ffmpeg.name}")
    assert chosen is not None
    for program, expected in (
        (chosen.ffmpeg, installed.ffmpeg),
        (chosen.ffprobe, installed.ffprobe),
    ):
        assert Path(program).is_absolute()
        # Not necessarily by the same path: on Fedora, /usr/sbin is another name for /usr/bin.
        assert Path(program).samefile(expected)
