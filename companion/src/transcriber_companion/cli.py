"""The command line: ``run`` (the default), ``fetch``, ``check``, and ``clean``."""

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
from .errors import CompanionError
from .fetching import OutputError, fetch
from .logs import configure_logging
from .server import StartError, bind_loopback, running_elevated, serve
from .tools import describe_ffmpeg, find_ffmpeg, yt_dlp_version
from .workspace import MARKER, Workspace, WorkspaceError

DEFAULTS = Config()


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="transcriber-companion",
        description="Retrieves audio you may download and hands it to Transcriber in your browser.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    commands = parser.add_subparsers(dest="command", metavar="command")
    run = commands.add_parser("run", help="start the companion (the default)")
    get = commands.add_parser("fetch", help="save the audio of one link to a file, and stop")
    check = commands.add_parser("check", help="check the installation without starting")
    clean = commands.add_parser("clean", help="delete all temporary files")

    get.add_argument(
        "url", nargs="?", metavar="URL", help="a link the companion supports; asked for if left out"
    )
    get.add_argument(
        "--output",
        type=Path,
        required=True,
        metavar="FILE",
        help="where to save it; the right extension is added, and no file is ever replaced",
    )
    for command in (run, check):
        command.add_argument(
            "--port", type=int, default=DEFAULT_PORT, help="local port (default: %(default)s)"
        )
    for command in (run, get, check, clean):
        command.add_argument(
            "--workspace",
            type=Path,
            default=DEFAULTS.workspace,
            help="folder for temporary files (default: %(default)s)",
        )
    for command in (run, get, check):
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
    for command in (run, get):
        command.add_argument(
            "--max-file-gb", type=float, default=DEFAULTS.max_file_bytes / GIB, help="default: 4"
        )
        command.add_argument(
            "--max-storage-gb",
            type=float,
            default=DEFAULTS.max_storage_bytes / GIB,
            help="default: 20",
        )
        command.add_argument(
            "--keep-free-gb",
            type=float,
            default=DEFAULTS.min_free_bytes / GIB,
            help="disk space never used (default: 1)",
        )
        command.add_argument(
            "--log-level", choices=["error", "warning", "info", "debug"], default="warning"
        )
        command.add_argument(
            "--log-file", type=Path, help="write the log to a file instead of this window"
        )
        command.add_argument(
            "--allow-elevated",
            action="store_true",
            help="start even as administrator or root, which the companion never needs",
        )
        # Lets the companion retrieve from a test server on this computer. Not for normal use.
        command.add_argument("--dev-media-host", action="append", help=argparse.SUPPRESS)
    return parser


def _config(options: argparse.Namespace) -> Config:
    """Settings from the command line. A command without one of the options uses its default."""
    given = vars(options)
    settings = {
        "port": given.get("port"),
        "workspace": options.workspace.expanduser().absolute(),
        "max_file_bytes": round(options.max_file_gb * GIB),
        "max_storage_bytes": round(options.max_storage_gb * GIB),
        "min_free_bytes": round(options.keep_free_gb * GIB),
        "ffmpeg": options.ffmpeg,
        "media_hosts": frozenset(parse_media_host(host) for host in options.dev_media_host or []),
    }
    if options.command == "run":
        settings |= {
            "origins": frozenset(parse_origin(url) for url in options.origin or [WEBSITE_ORIGIN]),
            "max_active": options.imports_at_once,
            "retain_seconds": options.retain_hours * 3600,
            "session_seconds": options.session_hours * 3600,
        }
    return Config(**{name: value for name, value in settings.items() if value is not None})


def _prepare(options: argparse.Namespace) -> Config:
    config = _config(options)
    if running_elevated() and not options.allow_elevated:
        raise StartError(
            "The companion does not need administrator or root rights, and is safer without them.\n"
            "Start it from a normal window."
        )
    configure_logging(options.log_level, options.log_file)
    return config


def _run(options: argparse.Namespace) -> int:
    config = _prepare(options)
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(serve(config, Console()))
    print("\nThe companion has stopped.")
    return 0


def _fetch(options: argparse.Namespace) -> int:
    config = _prepare(options)
    try:
        # Asking avoids trouble with characters that mean something to the terminal, such as "&",
        # and keeps links out of its history.
        url = options.url or input("Paste the link: ").strip()
        saved, audio = asyncio.run(fetch(config, url, options.output, print))
    except (EOFError, KeyboardInterrupt):
        print("Cancelled.")
        return 130
    print(f"Saved {saved} ({format_bytes(audio.bytes)}).")
    return 0


def _check(options: argparse.Namespace) -> int:
    nearest = next(
        folder for folder in (options.workspace, *options.workspace.parents) if folder.is_dir()
    )
    print(f"Companion  {__version__}")
    print(f"Python     {platform.python_version()}")
    print(f"yt-dlp     {yt_dlp_version()}")
    print(f"FFmpeg     {describe_ffmpeg(find_ffmpeg(options.ffmpeg))}")
    print(f"Workspace  {options.workspace} ({format_bytes(shutil.disk_usage(nearest).free)} free)")
    bind_loopback(options.port).close()
    print(f"Port       {options.port} is available")
    return 0


def _clean(options: argparse.Namespace) -> int:
    root = options.workspace.expanduser().absolute()
    if not (root / MARKER).is_file():
        print(f"The companion has no temporary files in {root}.")
        return 0
    workspace = Workspace(root, max_bytes=0, min_free_bytes=0)
    workspace.open()
    try:
        used = workspace.used_bytes()
        left = [folder for folder in workspace.folders() if not workspace.remove(folder)]
    finally:
        workspace.close()
    print(f"Deleted {format_bytes(used - workspace.used_bytes())} of temporary files.")
    if left:
        print("Some are still open in another program. Close it, then try again.")
        return 1
    return 0


_COMMANDS = {"run": _run, "fetch": _fetch, "check": _check, "clean": _clean}


def main(arguments: Sequence[str] | None = None) -> int:
    parser = _parser()
    given = list(sys.argv[1:] if arguments is None else arguments)
    # Options alone mean "run", so that starting it needs no command.
    if not given or (given[0].startswith("-") and given[0] not in {"-h", "--help", "--version"}):
        given.insert(0, "run")
    options = parser.parse_args(given)
    try:
        return _COMMANDS[options.command](options)
    except (CompanionError, ConfigError, OutputError, StartError, WorkspaceError) as error:
        print(error, file=sys.stderr)
        return 2
