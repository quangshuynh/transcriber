"""The command line: ``run`` (the default) and ``check``."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import platform
import shutil
import sys
from collections.abc import Sequence
from pathlib import Path

from . import __version__
from .config import (
    DEFAULT_PORT,
    GIB,
    WEBSITE_ORIGIN,
    Config,
    ConfigError,
    parse_media_host,
    parse_origin,
)
from .console import Console, format_bytes
from .logs import configure_logging
from .server import StartError, bind_loopback, running_elevated, serve
from .tools import find_ffmpeg, yt_dlp_version

DEFAULTS = Config()


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="transcriber-companion",
        description="Retrieves audio you may download and hands it to Transcriber in your browser.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    commands = parser.add_subparsers(dest="command", metavar="command")

    run = commands.add_parser("run", help="start the companion (the default)")
    check = commands.add_parser("check", help="check the installation without starting")
    for command in (run, check):
        command.add_argument(
            "--port", type=int, default=DEFAULT_PORT, help="local port (default: %(default)s)"
        )
        command.add_argument(
            "--workspace",
            type=Path,
            default=DEFAULTS.workspace,
            help="folder for temporary files (default: %(default)s)",
        )
        command.add_argument("--ffmpeg", help="path to ffmpeg, when it is not on the PATH")

    run.add_argument(
        "--origin",
        action="append",
        metavar="URL",
        help=f"website that may connect; repeat for several (default: {WEBSITE_ORIGIN})",
    )
    run.add_argument(
        "--imports-at-once", type=int, default=DEFAULTS.max_active, help="1 to 4 (default: 2)"
    )
    run.add_argument(
        "--max-file-gb", type=float, default=DEFAULTS.max_file_bytes / GIB, help="default: 4"
    )
    run.add_argument(
        "--max-storage-gb", type=float, default=DEFAULTS.max_storage_bytes / GIB, help="default: 20"
    )
    run.add_argument(
        "--keep-free-gb",
        type=float,
        default=DEFAULTS.min_free_bytes / GIB,
        help="disk space never used (default: 1)",
    )
    run.add_argument(
        "--retain-hours",
        type=float,
        default=DEFAULTS.retain_seconds / 3600,
        help="how long unfinished or unfetched imports are kept (default: 6)",
    )
    run.add_argument(
        "--session-hours",
        type=float,
        default=DEFAULTS.session_seconds / 3600,
        help="how long a website stays connected (default: 12)",
    )
    run.add_argument(
        "--log-level", choices=["error", "warning", "info", "debug"], default="warning"
    )
    run.add_argument("--log-file", type=Path, help="write the log to a file instead of this window")
    run.add_argument(
        "--allow-elevated",
        action="store_true",
        help="start even as administrator or root, which the companion never needs",
    )
    # Lets the companion retrieve from a test server on this computer. Not for normal use.
    run.add_argument("--dev-media-host", action="append", help=argparse.SUPPRESS)
    return parser


def _config(options: argparse.Namespace) -> Config:
    return Config(
        port=options.port,
        origins=frozenset(parse_origin(value) for value in options.origin or [WEBSITE_ORIGIN]),
        workspace=options.workspace.expanduser().absolute(),
        max_file_bytes=round(options.max_file_gb * GIB),
        max_storage_bytes=round(options.max_storage_gb * GIB),
        min_free_bytes=round(options.keep_free_gb * GIB),
        max_active=options.imports_at_once,
        retain_seconds=options.retain_hours * 3600,
        session_seconds=options.session_hours * 3600,
        ffmpeg=options.ffmpeg,
        media_hosts=frozenset(parse_media_host(value) for value in options.dev_media_host or []),
    )


def _run(options: argparse.Namespace) -> int:
    config = _config(options)
    if running_elevated() and not options.allow_elevated:
        raise StartError(
            "The companion does not need administrator or root rights, and is safer without them.\n"
            "Start it from a normal window."
        )
    configure_logging(options.log_level, options.log_file)
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(serve(config, Console()))
    print("\nThe companion has stopped.")
    return 0


def _check(options: argparse.Namespace) -> int:
    ffmpeg = find_ffmpeg(options.ffmpeg)
    nearest = next(
        folder for folder in (options.workspace, *options.workspace.parents) if folder.is_dir()
    )
    print(f"Companion  {__version__}")
    print(f"Python     {platform.python_version()}")
    print(f"yt-dlp     {yt_dlp_version()}")
    print(f"FFmpeg     {ffmpeg.version if ffmpeg else 'not found: video files need it'}")
    print(f"Workspace  {options.workspace} ({format_bytes(shutil.disk_usage(nearest).free)} free)")
    bind_loopback(options.port).close()
    print(f"Port       {options.port} is available")
    return 0


def main(arguments: Sequence[str] | None = None) -> int:
    parser = _parser()
    given = list(sys.argv[1:] if arguments is None else arguments)
    # Options alone mean "run", so that starting it needs no command.
    if not given or (given[0].startswith("-") and given[0] not in {"-h", "--help", "--version"}):
        given.insert(0, "run")
    options = parser.parse_args(given)
    try:
        return _check(options) if options.command == "check" else _run(options)
    except (ConfigError, StartError) as error:
        print(error, file=sys.stderr)
        return 2
