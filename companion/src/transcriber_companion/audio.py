"""Turns a retrieved file into audio the website can decode, changing as little as possible.

- A file that holds only audio browsers can decode is passed on untouched.
- The sound of a video is copied out unchanged, when browsers can decode it.
- Everything else is converted to FLAC, which compresses without losing anything.

FFmpeg sees fixed file names inside one import's folder and nothing else. It may not use the
network, and formats that merely point to other files, such as playlists, are not on its list.
"""

from __future__ import annotations

import asyncio
import contextlib
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ValidationError

from .errors import CompanionError, ErrorCode
from .logs import get_logger
from .processes import confined_process
from .protocol import AudioInfo
from .tools import FFmpeg
from .workspace import ImportFolder

log = get_logger("audio")

PROBE_SECONDS = 60.0
STALL_SECONDS = 120.0
"""How long FFmpeg may go without getting any further."""

MAX_SECONDS = 48 * 3600
"""How much sound FFmpeg may write. A file of a few bytes can announce years of silence."""

MAX_PROBE_BYTES = 1024**2
MAX_SAMPLE_RATE = 48_000
LATE_SECONDS = 0.1

_FORMATS = (
    "aac,ac3,aiff,amr,ape,asf,au,avi,caf,dts,eac3,flac,flv,matroska,mov,mp3,mpeg,mpegts,ogg,rm,"
    "shn,tta,w64,wav,wv"
)
"""The containers FFmpeg may open. Each holds its own media; none can refer to anything else."""

_BROWSER_CODECS = frozenset({"aac", "flac", "mp3", "opus", "vorbis"})
"""Besides PCM, which browsers can read in every variant."""

_PROTECTED_TAGS = frozenset({"aavd", "drmi", "drms", "enca", "encv"})


@dataclass(frozen=True, slots=True)
class Container:
    """A file format the website reads, under the name it uses."""

    name: str
    extension: str
    content_type: str
    ffmpeg: str
    """What ffprobe calls it."""


MP4 = Container("mp4", "m4a", "audio/mp4", "mov,mp4,m4a,3gp,3g2,mj2")
MP3 = Container("mp3", "mp3", "audio/mpeg", "mp3")
OGG = Container("ogg", "ogg", "audio/ogg", "ogg")
FLAC = Container("flac", "flac", "audio/flac", "flac")
_CONTAINERS = {
    container.name: container
    for container in (
        MP4,
        MP3,
        OGG,
        FLAC,
        Container("mov", "mov", "video/quicktime", MP4.ffmpeg),
        Container("matroska", "mka", "audio/x-matroska", "matroska,webm"),
        Container("webm", "webm", "audio/webm", "matroska,webm"),
        Container("wav", "wav", "audio/wav", "wav"),
        Container("adts", "aac", "audio/aac", "aac"),
        Container("mpegts", "ts", "video/mp2t", "mpegts"),
    )
}
_COPIED_INTO = {"aac": MP4, "mp3": MP3, "opus": OGG, "vorbis": OGG, "flac": FLAC}

SIGNATURE_BYTES = 512


def recognize(head: bytes) -> Container | None:
    """The container a file's first bytes announce, if it is one the website reads."""
    name = None
    if head[4:8] == b"ftyp":
        name = "mov" if head[8:12] == b"qt  " else "mp4"
    elif head[4:8] in {b"moov", b"mdat", b"wide", b"free", b"skip"}:
        name = "mov"
    elif head.startswith(b"\x1a\x45\xdf\xa3"):
        name = "webm" if b"webm" in head[:64] else "matroska"
    elif head[:4] in {b"RIFF", b"RF64"} and head[8:12] == b"WAVE":
        name = "wav"
    elif head.startswith(b"OggS"):
        name = "ogg"
    elif head.startswith(b"fLaC"):
        name = "flac"
    elif head.startswith(b"ID3"):
        name = "mp3"
    elif len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0:
        if head[1] & 0xF6 == 0xF0:
            name = "adts"
        elif head[1] & 0x06:
            name = "mp3"
    elif len(head) > 188 and head[0] == head[188] == 0x47:
        name = "mpegts"
    return _CONTAINERS[name] if name else None


# What ffprobe reports. Only the parts that matter here; it leaves out what it does not know.


class _Disposition(BaseModel):
    default: int = 0
    attached_pic: int = 0


class _Stream(BaseModel):
    codec_type: str = ""
    codec_name: str = ""
    codec_tag_string: str = ""
    channels: int = 0
    sample_rate: int = 0
    bits_per_raw_sample: int = 0
    bits_per_sample: int = 0
    start_time: float = 0
    disposition: _Disposition = _Disposition()
    tags: dict[str, str] = {}


class _SideData(BaseModel):
    side_data_type: str = ""


class _Packet(BaseModel):
    side_data_list: list[_SideData] = []


class _Format(BaseModel):
    format_name: str
    duration: float | None = None
    start_time: float = 0


class Media(BaseModel):
    """What is inside a file."""

    format: _Format
    streams: list[_Stream]
    packets: list[_Packet] = []

    @property
    def protected(self) -> bool:
        return (
            any(
                data.side_data_type == "Encryption info"
                for p in self.packets
                for data in p.side_data_list
            )
            or any(
                s.codec_tag_string in {"aavd", "drmi", "drms", "enca", "encv"} for s in self.streams
            )
            or any("enc_key_id" in stream.tags for stream in self.streams)
        )

    @property
    def has_video(self) -> bool:
        """Cover pictures do not count."""
        return any(s.codec_type == "video" and not s.disposition.attached_pic for s in self.streams)

    def main_audio(self) -> tuple[int, _Stream]:
        """The track players choose: the one marked as default, or else the first."""
        tracks = [stream for stream in self.streams if stream.codec_type == "audio"]
        if not tracks:
            raise CompanionError(ErrorCode.NO_AUDIO)
        chosen = next((track for track in tracks if track.disposition.default), tracks[0])
        return tracks.index(chosen), chosen


async def _output_of(command: list[str], folder: ImportFolder) -> bytes:
    output = bytearray()
    async with confined_process(command, folder=folder.path) as process:
        assert process.stdout is not None  # noqa: S101 - It was started with a pipe.
        while block := await process.stdout.read(65536):
            output += block
            if len(output) > MAX_PROBE_BYTES:
                break
        else:
            if await process.wait() == 0:
                return bytes(output)
    raise CompanionError(ErrorCode.PREPARATION_FAILED)


def _input(source: Path) -> list[str]:
    # The "file:" prefix keeps FFmpeg from reading anything else into a name.
    return [
        *("-protocol_whitelist", "file", "-format_whitelist", _FORMATS),
        *("-i", f"file:{source.name}"),
    ]


async def inspect(ffmpeg: FFmpeg, folder: ImportFolder, source: Path) -> Media:
    """Finds out what a file holds, without trusting its name or what the website said."""
    entries = (
        "format=format_name,duration,start_time"
        ":stream=codec_type,codec_name,codec_tag_string,channels,sample_rate,start_time"
        ",bits_per_raw_sample,bits_per_sample"
        ":stream_disposition=default,attached_pic"
        ":stream_tags=enc_key_id"
        ":packet=stream_index"
        ":packet_side_data=side_data_type"
    )
    command = [
        *(ffmpeg.ffprobe, "-v", "quiet", "-of", "json", "-show_entries", entries),
        *("-read_intervals", "%+#50"),
        *_input(source),
    ]
    try:
        output = await asyncio.wait_for(_output_of(command, folder), PROBE_SECONDS)
        return Media.model_validate_json(output)
    except (TimeoutError, ValidationError):
        raise CompanionError(ErrorCode.PREPARATION_FAILED) from None


@dataclass(frozen=True, slots=True)
class _Plan:
    """How to get from the retrieved file to the audio."""

    preparation: Literal["original", "extracted", "converted"]
    container: Container
    codec: str
    options: tuple[str, ...] = ()


def _choose(media: Media, container: Container | None) -> _Plan:
    if media.protected:
        raise CompanionError(ErrorCode.PROTECTED)
    track, audio = media.main_audio()
    pcm = audio.codec_name.startswith("pcm_")
    decodable = pcm or audio.codec_name in _BROWSER_CODECS
    if (
        decodable
        and container is not None
        and container.ffmpeg == media.format.format_name
        and not media.has_video
    ):
        return _Plan("original", container, audio.codec_name)

    selection = ("-map", f"0:a:{track}", "-vn", "-sn", "-dn")
    late = audio.start_time - media.format.start_time > LATE_SECONDS
    if audio.codec_name in _COPIED_INTO and not late:
        target = _COPIED_INTO[audio.codec_name]
        return _Plan("extracted", target, audio.codec_name, (*selection, "-c:a", "copy"))

    # Silence fills the gap when the sound starts after the picture, so that times still match.
    options = [*selection, "-c:a", "flac", "-af", "aresample=async=1:first_pts=0"]
    if audio.channels > 2:
        options += ["-ac", "2"]
    if audio.sample_rate > MAX_SAMPLE_RATE:
        options += ["-ar", str(MAX_SAMPLE_RATE)]
    # Compressed audio decodes to numbers with more digits than it ever had information.
    bits = max(audio.bits_per_raw_sample, audio.bits_per_sample)
    options += ["-sample_fmt", "s32" if bits > 16 else "s16"]
    return _Plan("converted", FLAC, "flac", tuple(options))


async def _write(
    ffmpeg: FFmpeg,
    folder: ImportFolder,
    source: Path,
    target: Path,
    plan: _Plan,
    max_bytes: int,
    on_progress: Callable[[float, int], None],
) -> float:
    """Lets FFmpeg carry out a plan. Returns how many seconds of audio it wrote."""
    muxer = {"m4a": "mp4"}.get(plan.container.extension, plan.container.extension)
    command = [
        *(ffmpeg.ffmpeg, "-v", "quiet", "-nostdin", "-nostats"),
        *("-progress", "pipe:1", "-stats_period", "0.5"),
        *_input(source),
        *plan.options,
        *("-map_metadata", "-1", "-map_chapters", "-1"),
        *("-f", muxer, "-y", f"file:{target.name}"),
    ]
    seconds, size = 0.0, 0
    reached, since = (seconds, size), time.monotonic()
    async with confined_process(command, folder=folder.path) as process:
        assert process.stdout is not None  # noqa: S101 - It was started with a pipe.
        while line := await asyncio.wait_for(process.stdout.readline(), STALL_SECONDS):
            name, _, value = line.decode("ascii", "replace").strip().partition("=")
            if name == "total_size" and value.isdecimal():
                size = int(value)
            elif name == "out_time_us" and value.isdecimal():
                seconds = int(value) / 1_000_000
            elif name == "progress":
                # It reports twice a second, also when it is stuck.
                if (seconds, size) != reached:
                    reached, since = (seconds, size), time.monotonic()
                elif time.monotonic() - since > STALL_SECONDS:
                    raise CompanionError(ErrorCode.PREPARATION_FAILED)
                if seconds > MAX_SECONDS or size > max_bytes:
                    raise CompanionError(ErrorCode.FILE_TOO_LARGE)
                on_progress(seconds, size)
        if await process.wait() != 0:
            raise CompanionError(ErrorCode.PREPARATION_FAILED)
    return seconds


def _make_way(target: Path) -> None:
    """Deletes what an earlier attempt left.

    An FFmpeg that outlived a crash of the companion may still be writing it. It then goes on with a
    file nobody sees, instead of in the middle of the new one.
    """
    target.unlink(missing_ok=True)


def _signature(source: Path) -> Container | None:
    with source.open("rb") as file:
        return recognize(file.read(SIGNATURE_BYTES))


def _describe(target: Path, plan: _Plan, duration: float | None) -> AudioInfo:
    return AudioInfo(
        bytes=target.stat().st_size,
        content_type=plan.container.content_type,
        extension=plan.container.extension,
        container=plan.container.name,
        codec=plan.codec or None,
        duration_seconds=duration or None,
        preparation=plan.preparation,
    )


async def prepare(
    ffmpeg: FFmpeg | None,
    folder: ImportFolder,
    source: Path,
    *,
    max_bytes: int,
    on_progress: Callable[[float, int], None],
) -> tuple[Path, AudioInfo]:
    """Replaces the retrieved file with the finished audio.

    ``on_progress`` receives the seconds and the bytes written so far, and may raise to stop. The
    retrieved file stays when anything goes wrong, so that another attempt need not download again.
    """
    container = _signature(source)
    duration: float | None = None
    if ffmpeg is None:
        # Browsers find the sound in these by themselves, even in a video.
        if container is None:
            raise CompanionError(ErrorCode.FFMPEG_REQUIRED)
        plan = _Plan("original", container, "")
    else:
        try:
            media = await inspect(ffmpeg, folder, source)
        except CompanionError:
            # Nothing FFmpeg may open, and no signature either: it never was media.
            raise CompanionError(
                ErrorCode.PREPARATION_FAILED if container else ErrorCode.NOT_MEDIA
            ) from None
        plan = _choose(media, container)
        duration = media.format.duration
    log.info("Audio: %s, %s", plan.preparation, plan.container.name)

    target = folder.file(f"audio.{plan.container.extension}")
    if ffmpeg is None or plan.preparation == "original":
        folder.rename(source, target)
    else:
        _make_way(target)
        try:
            duration = await _write(ffmpeg, folder, source, target, plan, max_bytes, on_progress)
        except BaseException as error:
            # Another attempt starts from the beginning, so this would only take up space.
            with contextlib.suppress(OSError):
                _make_way(target)
            if isinstance(error, TimeoutError):
                raise CompanionError(ErrorCode.PREPARATION_FAILED) from None
            raise
        folder.discard(source)
    return folder.owned(target), _describe(target, plan, duration)
