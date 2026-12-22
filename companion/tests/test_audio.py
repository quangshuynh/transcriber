"""Preparing audio with the real FFmpeg."""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

import pytest

from media import FIXTURES
from transcriber_companion import audio
from transcriber_companion.audio import inspect, prepare, recognize
from transcriber_companion.errors import CompanionError, ErrorCode
from transcriber_companion.processes import confined_process
from transcriber_companion.protocol import AudioInfo
from transcriber_companion.retrieval_worker import SOURCE
from transcriber_companion.tools import FFmpeg, find_ffmpeg
from transcriber_companion.workspace import ImportFolder


@pytest.fixture(scope="session")
def ffmpeg() -> FFmpeg:
    found = find_ffmpeg()
    if found is None:
        if "CI" in os.environ:
            pytest.fail("FFmpeg is missing, so nothing here would be tested.")
        pytest.skip("needs FFmpeg")
    return found


@pytest.fixture
def folder(tmp_path: Path) -> ImportFolder:
    return ImportFolder(tmp_path)


def make(ffmpeg: FFmpeg, target: Path, *options: str) -> None:
    command = [ffmpeg.ffmpeg, "-v", "error", "-nostdin", *options, str(target)]
    subprocess.run(command, check=True, timeout=60)


def ignore(_seconds: float, _size: int) -> None:
    pass


def prepared(
    ffmpeg: FFmpeg | None,
    folder: ImportFolder,
    source: Path | None = None,
    on_progress: Callable[[float, int], None] = ignore,
    max_bytes: int = 10**9,
) -> tuple[Path, AudioInfo]:
    """Prepares a file; without one, what a test already put in the folder."""
    if source is not None:
        shutil.copyfile(source, folder.path / SOURCE)
    work = prepare(
        ffmpeg, folder, folder.path / SOURCE, max_bytes=max_bytes, on_progress=on_progress
    )
    return asyncio.run(work)


def refusal(
    ffmpeg: FFmpeg | None,
    folder: ImportFolder,
    source: Path | None = None,
    max_bytes: int = 10**9,
) -> ErrorCode:
    with pytest.raises(CompanionError) as refused:
        prepared(ffmpeg, folder, source, max_bytes=max_bytes)
    assert [file.name for file in folder.files()] == [SOURCE]  # Kept for another attempt.
    return refused.value.code


def digest(ffmpeg: FFmpeg, file: Path, *options: str) -> str:
    """Identifies the sound in a file: the packets as stored, or decoded with other options."""
    command = [ffmpeg.ffmpeg, "-v", "error", "-nostdin", "-i", str(file), "-map", "0:a:0"]
    result = subprocess.run(
        [*command, *(options or ("-c", "copy")), "-f", "md5", "-"],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return result.stdout.strip()


@pytest.mark.parametrize(
    ("name", "container", "codec"),
    [
        ("speech.aac", "adts", "aac"),
        ("speech.flac", "flac", "flac"),
        ("speech.m4a", "mp4", "aac"),
        ("speech.mp3", "mp3", "mp3"),
        ("speech.ogg", "ogg", "opus"),
        ("speech.wav", "wav", "pcm_s16le"),
    ],
)
def test_readable_audio_is_not_touched(
    ffmpeg: FFmpeg, folder: ImportFolder, name: str, container: str, codec: str
) -> None:
    file, audio = prepared(ffmpeg, folder, FIXTURES / name)
    assert file.read_bytes() == (FIXTURES / name).read_bytes()
    assert (audio.preparation, audio.container, audio.codec) == ("original", container, codec)
    assert audio.bytes == file.stat().st_size
    assert audio.duration_seconds == pytest.approx(11, abs=0.1)
    assert file.name == f"audio.{audio.extension}"
    assert folder.files() == [file]


@pytest.mark.parametrize(
    ("name", "container", "codec"),
    [
        ("speech.mp4", "mp4", "aac"),
        ("speech.mov", "mp4", "aac"),
        ("speech.mkv", "mp4", "aac"),
        ("speech.webm", "ogg", "opus"),
    ],
)
def test_the_sound_of_a_video_is_copied_out_unchanged(
    ffmpeg: FFmpeg, folder: ImportFolder, name: str, container: str, codec: str
) -> None:
    file, audio = prepared(ffmpeg, folder, FIXTURES / name)
    assert (audio.preparation, audio.container, audio.codec) == ("extracted", container, codec)
    assert digest(ffmpeg, file) == digest(ffmpeg, FIXTURES / name)
    assert audio.duration_seconds == pytest.approx(11, abs=0.1)
    assert audio.bytes < (FIXTURES / name).stat().st_size
    assert folder.files() == [file]


def test_other_formats_are_converted_without_loss(ffmpeg: FFmpeg, folder: ImportFolder) -> None:
    source = FIXTURES / "sample.avi"
    file, audio = prepared(ffmpeg, folder, source)
    assert (audio.preparation, audio.container, audio.codec) == ("converted", "flac", "flac")
    samples = ("-c", "pcm_s16le")
    assert digest(ffmpeg, file, *samples) == digest(ffmpeg, source, *samples)
    assert audio.duration_seconds == pytest.approx(1, abs=0.05)


def test_surround_sound_and_high_rates_are_reduced(ffmpeg: FFmpeg, folder: ImportFolder) -> None:
    noise = "anoisesrc=d=1:r=96000,aformat=channel_layouts=5.1"
    make(ffmpeg, folder.path / SOURCE, "-f", "lavfi", "-i", noise, "-c", "wavpack", "-f", "wv")
    file, audio = prepared(ffmpeg, folder)
    assert audio.preparation == "converted"
    _, stream = asyncio.run(inspect(ffmpeg, folder, file)).main_audio()
    assert (stream.channels, stream.sample_rate) == (2, 48_000)


def test_the_default_track_is_used(ffmpeg: FFmpeg, folder: ImportFolder) -> None:
    speech = str(FIXTURES / "speech.wav")
    make(
        ffmpeg,
        folder.path / SOURCE,
        *("-f", "lavfi", "-i", "color=s=16x16:d=1", "-t", "1", "-i", speech, "-i", speech),
        *("-map", "0:v", "-map", "1:a", "-map", "2:a", "-t", "1"),
        *("-c:v", "mpeg4", "-c:a:0", "aac", "-c:a:1", "flac"),
        *("-disposition:a:0", "0", "-disposition:a:1", "default", "-f", "matroska"),
    )
    _, audio = prepared(ffmpeg, folder)
    assert (audio.preparation, audio.codec) == ("extracted", "flac")


def test_sound_that_starts_late_keeps_its_time(ffmpeg: FFmpeg, folder: ImportFolder) -> None:
    """Without the silence in front, every time in the transcript would be two seconds early."""
    make(
        ffmpeg,
        folder.path / SOURCE,
        *("-f", "lavfi", "-i", "color=s=16x16:d=4", "-itsoffset", "2"),
        *("-i", str(FIXTURES / "speech.mp3"), "-t", "4", "-c:v", "mpeg4", "-c:a", "copy"),
        *("-f", "matroska"),
    )
    _, audio = prepared(ffmpeg, folder)
    assert audio.preparation == "converted"
    assert audio.duration_seconds == pytest.approx(4, abs=0.1)


def test_cover_pictures_are_not_video(ffmpeg: FFmpeg, folder: ImportFolder) -> None:
    cover = folder.path / "cover.png"
    make(ffmpeg, cover, "-f", "lavfi", "-i", "color=s=16x16", "-frames:v", "1")
    make(
        ffmpeg,
        folder.path / SOURCE,
        *("-i", str(FIXTURES / "speech.mp3"), "-i", str(cover), "-map", "0:a", "-map", "1:v"),
        *("-c", "copy", "-disposition:v:0", "attached_pic", "-f", "mp3"),
    )
    cover.unlink()
    assert prepared(ffmpeg, folder)[1].preparation == "original"


@pytest.mark.parametrize(
    ("name", "code"),
    [
        ("no-audio.mp4", ErrorCode.NO_AUDIO),
        ("encrypted.mp4", ErrorCode.PROTECTED),
        ("not-media.mp4", ErrorCode.NOT_MEDIA),
    ],
)
def test_files_without_usable_sound(
    ffmpeg: FFmpeg, folder: ImportFolder, name: str, code: ErrorCode
) -> None:
    assert refusal(ffmpeg, folder, FIXTURES / name) is code


@pytest.mark.security
@pytest.mark.parametrize(
    "content",
    [
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n{secret}\n#EXT-X-ENDLIST\n",
        "#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:9/internal\n#EXT-X-ENDLIST\n",
        "ffconcat version 1.0\nfile '{secret}'\n",
        '<?xml version="1.0"?><MPD><BaseURL>{secret}</BaseURL></MPD>',
        "v=0\no=- 0 0 IN IP4 127.0.0.1\ns=x\nc=IN IP4 127.0.0.1\nm=audio 5004 RTP/AVP 0\n",
    ],
)
def test_files_cannot_lead_to_other_files(
    ffmpeg: FFmpeg, folder: ImportFolder, tmp_path_factory: pytest.TempPathFactory, content: str
) -> None:
    secret = tmp_path_factory.mktemp("private") / "secret.wav"
    shutil.copyfile(FIXTURES / "speech.wav", secret)
    text = content.format(secret=secret.as_posix())
    (folder.path / SOURCE).write_text(text, encoding="utf-8")
    assert refusal(ffmpeg, folder) is ErrorCode.NOT_MEDIA


def test_without_ffmpeg_browsers_get_what_they_can_read(folder: ImportFolder) -> None:
    file, audio = prepared(None, folder, FIXTURES / "speech.mp4")
    assert file.read_bytes() == (FIXTURES / "speech.mp4").read_bytes()
    assert (audio.preparation, audio.container, audio.codec) == ("original", "mp4", None)
    assert audio.duration_seconds is None


def test_without_ffmpeg_other_formats_say_what_is_missing(folder: ImportFolder) -> None:
    assert refusal(None, folder, FIXTURES / "sample.avi") is ErrorCode.FFMPEG_REQUIRED


@pytest.fixture
def lecture(ffmpeg: FFmpeg, folder: ImportFolder) -> ImportFolder:
    """An hour in a format that has to be converted, which takes a while."""
    minute = folder.path / "minute.mp2"
    tone = "sine=d=60"
    make(ffmpeg, minute, "-f", "lavfi", "-i", tone, "-ar", "48000", "-c:a", "mp2", "-b:a", "64k")
    hour = ("-stream_loop", "59", "-i", str(minute), "-c", "copy", "-f", "mp2")
    make(ffmpeg, folder.path / SOURCE, *hour)
    minute.unlink()
    return folder


def test_progress_is_measured(ffmpeg: FFmpeg, lecture: ImportFolder) -> None:
    steps: list[tuple[float, int]] = []
    _, audio = prepared(ffmpeg, lecture, on_progress=lambda *step: steps.append(step))
    assert audio.preparation == "converted"
    assert steps == sorted(steps)
    assert steps[-1] == (audio.duration_seconds, audio.bytes)
    assert audio.duration_seconds == pytest.approx(3600, abs=1)


@pytest.mark.security
def test_a_small_file_cannot_turn_into_days_of_silence(
    ffmpeg: FFmpeg, folder: ImportFolder, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two seconds of sound, the second one more than a day after the first."""
    late = "asetpts=PTS+gte(T\\,1)*100000/TB"
    gap = folder.path / "gap.mkv"
    make(ffmpeg, gap, "-f", "lavfi", "-i", "sine=d=2", "-af", late, "-c", "ac3")
    folder.rename(gap, folder.path / SOURCE)
    assert (folder.path / SOURCE).stat().st_size < 100_000
    monkeypatch.setattr(audio, "MAX_SECONDS", 600)
    assert refusal(ffmpeg, folder) is ErrorCode.FILE_TOO_LARGE


@pytest.mark.security
def test_what_ffmpeg_writes_is_limited(ffmpeg: FFmpeg, lecture: ImportFolder) -> None:
    assert refusal(ffmpeg, lecture, max_bytes=1_000_000) is ErrorCode.FILE_TOO_LARGE


@pytest.mark.security
def test_ffmpeg_that_gets_nowhere_is_given_up_on(
    ffmpeg: FFmpeg, folder: ImportFolder, monkeypatch: pytest.MonkeyPatch
) -> None:
    """It reports twice a second, whether or not there is any progress."""
    report = "print('out_time_us=5\\ntotal_size=5\\nprogress=continue', flush=True)"
    stuck = [sys.executable, "-c", f"import time\nwhile True:\n {report}\n time.sleep(0.05)"]
    monkeypatch.setattr(
        audio,
        "confined_process",
        lambda command, **options: confined_process(
            stuck if "-progress" in command else command, **options
        ),
    )
    monkeypatch.setattr(audio, "STALL_SECONDS", 0.5)
    assert refusal(ffmpeg, folder, FIXTURES / "sample.avi") is ErrorCode.PREPARATION_FAILED


def test_a_full_disk_stops_ffmpeg(ffmpeg: FFmpeg, lecture: ImportFolder) -> None:
    def full(_seconds: float, _size: int) -> None:
        raise CompanionError(ErrorCode.STORAGE_FULL)

    with pytest.raises(CompanionError) as stopped:
        prepared(ffmpeg, lecture, on_progress=full)
    assert stopped.value.code is ErrorCode.STORAGE_FULL
    # Windows would not have let go of the unfinished audio while FFmpeg still runs.
    assert [file.name for file in lecture.files()] == [SOURCE]


def test_cancelling_stops_ffmpeg(ffmpeg: FFmpeg, lecture: ImportFolder) -> None:
    target = lecture.path / "audio.flac"

    async def cancel_halfway() -> None:
        source = lecture.path / SOURCE
        work = prepare(ffmpeg, lecture, source, max_bytes=10**9, on_progress=ignore)
        task = asyncio.create_task(work)
        while not target.exists():
            assert not task.done()
            await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel_halfway())
    assert [file.name for file in lecture.files()] == [SOURCE]


@pytest.mark.skipif(sys.platform == "win32", reason="Windows ends FFmpeg with the companion.")
def test_a_leftover_ffmpeg_cannot_spoil_the_sound(ffmpeg: FFmpeg, folder: ImportFolder) -> None:
    """After a crash it may still be writing when the restarted companion tries again."""
    with (folder.path / "audio.flac").open("wb") as leftover:
        file, audio = prepared(ffmpeg, folder, FIXTURES / "sample.avi")
        leftover.write(b"\0" * 1_000_000)
        leftover.flush()
        assert file.stat().st_size == audio.bytes


def test_signatures_match_the_ones_the_website_knows() -> None:
    expected = {
        "speech.aac": "adts",
        "speech.flac": "flac",
        "speech.m4a": "mp4",
        "speech.mkv": "matroska",
        "speech.mov": "mov",
        "speech.mp3": "mp3",
        "speech.ogg": "ogg",
        "speech.wav": "wav",
        "speech.webm": "webm",
        "sample.avi": None,
        "not-media.mp4": None,
    }
    for name, container in expected.items():
        found = recognize((FIXTURES / name).read_bytes()[:512])
        assert (found.name if found else None) == container, name
    assert recognize(b"") is None
    assert recognize(b"\xff") is None
    packets = b"G" + bytes(187)
    stream = recognize(packets * 3)
    assert stream is not None
    assert stream.name == "mpegts"
