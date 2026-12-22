"""Keeps the retrieval process to its one job.

yt-dlp follows whatever websites answer, so the process it runs in is confined by an audit hook:
Python announces every connection, file change, and new process to it before carrying it out. The
process may connect to public addresses over https, write files in its own folder, and nothing else.

This protects against being misled by a link, a redirect, a DNS answer, or odd metadata. It is not
a sandbox for hostile code, which could find ways around a hook inside its own process.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import NoReturn
from urllib.parse import urlsplit

from .addresses import is_public_address
from .errors import ErrorCode

_WRITING = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND

_NEVER = (
    "ftplib.connect",
    "os.exec",
    "os.fork",
    "os.forkpty",
    "os.posix_spawn",
    "os.spawn",
    "os.startfile",
    "os.startfile/2",
    "os.system",
    "pty.spawn",
    "socket.bind",
    "socket.sendmsg",
    "socket.sendto",
    "subprocess.Popen",
)

_CHANGES = {
    # Events that change files, and how many of their first arguments are paths.
    "os.chmod": 1,
    "os.chown": 1,
    "os.link": 2,
    "os.mkdir": 1,
    "os.remove": 1,
    "os.rename": 2,
    "os.rmdir": 1,
    "os.symlink": 2,
    "os.truncate": 1,
    "os.utime": 1,
}


class Refused(BaseException):
    """Something the retrieval process may not do.

    Not an ordinary exception, so that yt-dlp neither retries nor mistakes it for a bad network.
    """

    def __init__(self, code: ErrorCode, event: str) -> None:
        super().__init__(event)
        self.code = code


class Guard:
    """The audit hook. Once installed, it stays for as long as the process lives."""

    def __init__(self, folder: Path, media_hosts: frozenset[tuple[str, int]] = frozenset()) -> None:
        self._folder = folder.resolve()
        self._media_hosts = media_hosts

    def install(self) -> None:
        sys.addaudithook(self.check)

    def check(self, event: str, args: tuple[object, ...]) -> None:
        if event == "open":
            self._open(event, args)
        elif event == "socket.connect":
            self._connect(event, args[1])
        elif event == "urllib.Request":
            self._request(event, str(args[0]))
        elif event in _CHANGES:
            for path in args[: _CHANGES[event]]:
                self._change(event, path)
        elif event in _NEVER:
            self._refuse(ErrorCode.INTERNAL, event)

    @staticmethod
    def _refuse(code: ErrorCode, event: str) -> NoReturn:
        raise Refused(code, event)

    def _request(self, event: str, url: str) -> None:
        """Every request, including the ones redirects lead to."""
        parts = urlsplit(url)
        if parts.scheme == "https":
            return
        if parts.scheme != "http" or (parts.hostname, parts.port) not in self._media_hosts:
            self._refuse(ErrorCode.INSECURE_LINK, event)

    def _connect(self, event: str, address: object) -> None:
        """Every connection, by the numeric address it is about to be made to."""
        if isinstance(address, tuple) and len(address) >= 2:
            host, port = str(address[0]), address[1]
            if is_public_address(host) or (host, port) in self._media_hosts:
                return
        self._refuse(ErrorCode.PRIVATE_ADDRESS, event)

    def _open(self, event: str, args: tuple[object, ...]) -> None:
        path, mode, flags = args[:3]
        by_mode = isinstance(mode, str) and not set(mode).isdisjoint("wax+")
        by_flags = isinstance(flags, int) and flags & _WRITING != 0
        if by_mode or by_flags:
            self._change(event, path)

    def _change(self, event: str, path: object) -> None:
        if isinstance(path, int):
            return  # A file that is already open.
        if isinstance(path, (str, bytes, os.PathLike)):
            # Resolved, so that a link inside the folder does not lead out of it.
            target = Path(os.fsdecode(path)).resolve()
            if target.parent == self._folder:
                return
        self._refuse(ErrorCode.INTERNAL, event)
