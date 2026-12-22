"""Runs the real service on a free local port, and talks to it the way a browser would."""

from __future__ import annotations

import asyncio
import dataclasses
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import httpx
import uvicorn

from transcriber_companion.config import WEBSITE_ORIGIN, Config
from transcriber_companion.server import serve
from transcriber_companion.tools import FFmpeg

MIB = 1024 * 1024


class RecordingNotifier:
    """Stands in for the companion's window, and for the person reading it."""

    def __init__(self) -> None:
        self.port = 0
        self.codes: list[tuple[str, str]] = []
        self.paired_origins: list[str] = []
        self.ready = threading.Event()

    def started(self, config: Config, port: int, yt_dlp: str, ffmpeg: FFmpeg | None) -> None:
        self.port = port

    def pairing_code(self, origin: str, code: str, seconds: float) -> None:
        self.codes.append((origin, code))

    def paired(self, origin: str) -> None:
        self.paired_origins.append(origin)


@dataclasses.dataclass
class Running:
    """A started companion."""

    config: Config
    notifier: RecordingNotifier
    server: uvicorn.Server
    thread: threading.Thread
    clients: list[httpx.Client] = dataclasses.field(default_factory=list)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.notifier.port}"

    def browser(self, origin: str | None = WEBSITE_ORIGIN, **headers: str) -> httpx.Client:
        """A client sending what a page of ``origin`` cannot avoid sending."""
        sent = {"sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", **headers}
        if origin is not None:
            sent["origin"] = origin
        client = httpx.Client(base_url=self.url, headers=sent, timeout=30, trust_env=False)
        self.clients.append(client)
        return client

    def paired(self, origin: str = WEBSITE_ORIGIN) -> httpx.Client:
        """Pairs like a person would: starts on the website, reads the code, and types it."""
        client = self.browser(origin)
        pairing_id = client.post("/v1/pairing", json={}).raise_for_status().json()["pairingId"]
        shown_for, code = self.notifier.codes[-1]
        assert shown_for == origin
        answer = client.post("/v1/pairing/confirm", json={"pairingId": pairing_id, "code": code})
        client.headers["authorization"] = f"Bearer {answer.raise_for_status().json()['token']}"
        return client

    def stop(self) -> None:
        for client in self.clients:
            client.close()
        self.server.should_exit = True
        self.thread.join(timeout=20)
        assert not self.thread.is_alive(), "the service did not stop"


def config_for(folder: Path, **changes: object) -> Config:
    settings: dict[str, object] = {
        "port": 0,
        "workspace": folder / "workspace",
        "min_free_bytes": 0,
        "max_file_bytes": 64 * MIB,
        "max_storage_bytes": 256 * MIB,
    }
    return Config(**(settings | changes))  # type: ignore[arg-type]


def start(config: Config) -> Running:
    notifier = RecordingNotifier()
    servers: list[uvicorn.Server] = []
    failures: list[BaseException] = []

    def run() -> None:
        try:
            asyncio.run(serve(config, notifier, servers.append))
        except BaseException as error:
            failures.append(error)

    thread = threading.Thread(target=run, name="companion")
    thread.start()
    for _ in range(1000):
        if failures:
            thread.join()
            raise failures[0]
        if servers and servers[0].started:
            return Running(config, notifier, servers[0], thread)
        thread.join(0.01)
    raise AssertionError("the service did not start")


@contextmanager
def running(config: Config) -> Iterator[Running]:
    companion = start(config)
    try:
        yield companion
    finally:
        companion.stop()
