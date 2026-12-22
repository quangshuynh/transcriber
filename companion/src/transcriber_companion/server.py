"""Starts and stops the service."""

from __future__ import annotations

import asyncio
import os
import socket
import sys
from collections.abc import Callable

import uvicorn
from uvicorn.protocols.http.h11_impl import H11Protocol

from .app import create_app
from .config import LOOPBACK, Config
from .console import Notifier
from .logs import get_logger
from .service import Companion
from .tools import find_ffmpeg, yt_dlp_version
from .workspace import Workspace, WorkspaceError

log = get_logger("server")

MAX_CONNECTIONS = 64
"""With more than these, requests are turned away."""

KEPT_CONNECTIONS = 48
"""With more than these, unused ones are closed."""


class StartError(Exception):
    """The service cannot start, explained for the person who tried."""


def running_elevated() -> bool:
    """Whether this process has administrator or root rights, which it never needs."""
    if sys.platform == "win32":
        import ctypes

        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    return os.geteuid() == 0


def bind_loopback(port: int) -> socket.socket:
    """Claims the port on 127.0.0.1, and only there."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32":
            # SO_REUSEADDR on Windows would let another program take over a port that is in use,
            # and with it the website's requests.
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((LOOPBACK, port))
    except OSError as error:
        listener.close()
        raise StartError(
            f"Port {port} is in use. The companion may already be running in another window.\n"
            "If it is not, start it with --port and another number, and enter that number on the\n"
            f"website before you connect. Whatever uses port {port} now could read a code you\n"
            "enter before that."
        ) from error
    return listener


class _Connection(H11Protocol):
    """Makes room for a new connection by closing the ones that have been unused the longest.

    Every website can make the browser open connections to this computer, without anyone being
    asked, because nothing is sent through them. The server never closes a connection that had no
    request yet, so they would add up until it turns everyone away.
    """

    unused_since = 0.0

    @property
    def unused(self) -> bool:
        return self.cycle is None or self.cycle.response_complete

    def connection_made(  # type: ignore[override]  # As in the class this extends.
        self, transport: asyncio.Transport
    ) -> None:
        super().connection_made(transport)
        self.unused_since = self.loop.time()
        # Those that are closing already are gone before the next request is read.
        kept = [
            connection
            for connection in self.connections
            if isinstance(connection, _Connection) and not connection.transport.is_closing()
        ]
        closable = [connection for connection in kept if connection.unused]
        closable.sort(key=lambda connection: connection.unused_since)
        for connection in closable[: max(0, len(kept) - KEPT_CONNECTIONS)]:
            connection.shutdown()

    def on_response_complete(self) -> None:
        self.unused_since = self.loop.time()
        super().on_response_complete()


async def serve(
    config: Config, notifier: Notifier, on_server: Callable[[uvicorn.Server], None] | None = None
) -> None:
    """Runs until asked to stop, by Ctrl+C or through the server handed to ``on_server``."""
    listener = bind_loopback(config.port)
    workspace = Workspace(
        config.workspace,
        max_bytes=config.max_storage_bytes,
        min_free_bytes=config.min_free_bytes,
    )
    try:
        port: int = listener.getsockname()[1]
        workspace.open()
        companion = Companion(
            config=config,
            workspace=workspace,
            yt_dlp=yt_dlp_version(),
            ffmpeg=find_ffmpeg(config.ffmpeg),
            notifier=notifier,
        )
        server = uvicorn.Server(
            uvicorn.Config(
                create_app(companion, port),
                access_log=False,
                date_header=False,
                h11_max_incomplete_event_size=16 * 1024,
                http=_Connection,
                limit_concurrency=MAX_CONNECTIONS,
                log_config=None,
                # On by default, and would believe any local program about who is calling.
                proxy_headers=False,
                server_header=False,
                timeout_graceful_shutdown=5,
                timeout_keep_alive=15,
                ws="none",
            )
        )
        if on_server is not None:
            on_server(server)
        await companion.imports.open()
        notifier.started(config, port, companion.yt_dlp, companion.ffmpeg)
        log.info("Started on port %d", port)
        try:
            await server.serve(sockets=[listener])
        finally:
            await companion.imports.close()
    except WorkspaceError as error:
        raise StartError(str(error)) from error
    finally:
        workspace.close()
        listener.close()
        log.info("Stopped")
