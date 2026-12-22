"""Measures the memory and disk space the companion needs for long recordings.

    python bench/companion-memory.py --minutes 180

It generates three recordings that the companion treats differently, serves them from this computer,
and imports each one the way the website does, while sampling the memory of all of the companion's
processes. The results are printed as a table.

Needs FFmpeg, the psutil package, and an installed companion: starting it once installs it into
companion/.venv. COMPANION_PYTHON names another Python to use, as in the browser tests.
"""

import argparse
import contextlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from collections import defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import psutil

ROOT = Path(__file__).resolve().parent.parent
RECORDINGS = ROOT / ".cache" / "long"
SAMPLE_SECONDS = 0.03
SOUND = ("-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000")
PICTURE = ("-f", "lavfi", "-i", "color=black:size=320x180:rate=1")

KINDS = {
    # What happens to it: the file's ending, its type, and how FFmpeg makes one.
    "original": ("wav", "audio/wav", (*SOUND, "-ac", "1", "-ar", "16000")),
    "extracted": ("mp4", "video/mp4", (*PICTURE, *SOUND, "-c:a", "aac", "-b:a", "96k")),
    "converted": ("mka", "audio/x-matroska", (*SOUND, "-c:a", "ac3", "-b:a", "192k")),
}


def installed_python() -> str:
    folder, name = ("Scripts", "python.exe") if os.name == "nt" else ("bin", "python")
    python = os.environ.get("COMPANION_PYTHON") or ROOT / "companion" / ".venv" / folder / name
    if not Path(python).exists():
        raise SystemExit("Start the companion once, which installs it, or set COMPANION_PYTHON.")
    return str(python)


def recording(kind: str, minutes: int) -> Path:
    ending, _, options = KINDS[kind]
    file = RECORDINGS / f"companion-{minutes}m.{ending}"
    if not file.exists():
        print(f"Generating {file.name}")
        RECORDINGS.mkdir(parents=True, exist_ok=True)
        command = ["ffmpeg", "-v", "error", "-y", *options, "-t", str(minutes * 60), str(file)]
        subprocess.run(command, check=True)
    return file


class Media(BaseHTTPRequestHandler):
    """Serves the generated recordings."""

    def do_GET(self) -> None:
        file = RECORDINGS / Path(self.path).name
        types = {ending: content_type for ending, content_type, _ in KINDS.values()}
        self.send_response(200)
        self.send_header("Content-Type", types[file.suffix[1:]])
        self.send_header("Content-Length", str(file.stat().st_size))
        self.end_headers()
        # yt-dlp looks at the beginning of a file first, and hangs up.
        try:
            with file.open("rb") as source:
                shutil.copyfileobj(source, self.wfile, 1024 * 1024)
        except ConnectionError:
            self.close_connection = True

    def log_message(self, *_arguments: object) -> None:
        pass


class Companion:
    """A companion of its own, with a website connected to it."""

    def __init__(self, workspace: Path, media: str) -> None:
        self.workspace = workspace
        self.token = ""
        options = ["--port", "28850", "--workspace", str(workspace), "--dev-media-host", media]
        self.process = subprocess.Popen(
            [installed_python(), "-u", "-m", "transcriber_companion", "run", *options],
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )

    def read_until(self, pattern: str) -> str:
        for line in self.process.stdout:
            if found := re.search(pattern, line):
                return found[1]
        raise SystemExit("The companion did not start.")

    def ask(self, method: str, path: str, body: object = None):
        headers = {"Origin": "https://quangshuynh.github.io", "Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None if body is None else json.dumps(body).encode()
        url = f"http://127.0.0.1:28850{path}"
        request = urllib.request.Request(url, data=data, method=method, headers=headers)
        return urllib.request.urlopen(request, timeout=60)

    def connect(self) -> None:
        self.read_until(r"Address +(\S+)")
        time.sleep(0.5)
        pairing = json.load(self.ask("POST", "/v1/pairing", {}))
        code = self.read_until(r"Pairing code: (\S+)")
        answer = {"pairingId": pairing["pairingId"], "code": code}
        self.token = json.load(self.ask("POST", "/v1/pairing/confirm", answer))["token"]

    def stored(self) -> int:
        total = 0
        for file in self.workspace.rglob("*"):
            with contextlib.suppress(OSError):  # Deleted meanwhile.
                total += file.stat().st_size if file.is_file() else 0
        return total


class Memory(threading.Thread):
    """Samples the peak memory of each of the companion's processes, by what it does."""

    def __init__(self, process: "subprocess.Popen[str]") -> None:
        super().__init__(daemon=True)
        self.root = psutil.Process(process.pid)
        self.peaks: dict[str, int] = defaultdict(int)

    def run(self) -> None:
        while self.root.is_running():
            try:
                for process in (self.root, *self.root.children(recursive=True)):
                    self.look_at(process)
            except psutil.Error:
                pass
            time.sleep(SAMPLE_SECONDS)

    def look_at(self, process: psutil.Process) -> None:
        try:
            name, line = process.name().lower(), " ".join(process.cmdline())
            used = process.memory_info()
        except psutil.Error:  # It has just ended.
            return
        role = "service"
        if "retrieval_worker" in line:
            role = "retrieval"
        elif name.startswith(("ffmpeg", "ffprobe")):
            role = name[: 7 if name.startswith("ffprobe") else 6]
        # Memory of its own where the system tells, otherwise what it has in use altogether.
        size = getattr(used, "private", used.rss)
        self.peaks[role] = max(self.peaks[role], size)


def measure(companion: Companion, memory: Memory, media: str, kind: str, minutes: int) -> list[str]:
    file = recording(kind, minutes)
    path = f"/v1/imports/{kind}"
    memory.peaks.clear()
    begun, stored = time.monotonic(), 0
    companion.ask("PUT", path, {"url": f"http://{media}/{file.name}"})
    while (status := json.load(companion.ask("GET", path)))["state"] not in {"ready", "failed"}:
        stored = max(stored, companion.stored())
        time.sleep(0.1)
    if status["state"] == "failed":
        raise SystemExit(f"{file.name}: {status['error']['message']}")
    audio, ready = status["audio"], time.monotonic()
    assert audio["preparation"] == kind
    assert abs(audio["durationSeconds"] - minutes * 60) < 1
    received = 0
    with companion.ask("GET", f"{path}/audio") as answer:
        while block := answer.read(1024 * 1024):
            received += len(block)
    sent = time.monotonic()
    assert received == audio["bytes"]
    companion.ask("DELETE", path)

    def mb(count: int) -> str:
        return f"{count / 1e6:.1f} MB"

    peaks = [
        mb(memory.peaks[role]) if role in memory.peaks else "–"
        for role in ("service", "retrieval", "ffprobe", "ffmpeg")
    ]
    size = f"{mb(file.stat().st_size)} → {mb(received)}"
    times = [f"{ready - begun:.1f} s", f"{sent - ready:.1f} s"]
    return [f"{file.suffix[1:].upper()}, {kind}", size, *times, *peaks, mb(stored)]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.partition("\n")[0])
    parser.add_argument("--minutes", type=int, default=180)
    minutes = parser.parse_args().minutes
    for kind in KINDS:
        recording(kind, minutes)
    server = ThreadingHTTPServer(("127.0.0.1", 0), Media)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    media = f"127.0.0.1:{server.server_port}"
    workspace = Path(tempfile.mkdtemp(prefix="transcriber-memory-"))
    companion = Companion(workspace, media)
    try:
        companion.connect()
        memory = Memory(companion.process)
        memory.start()
        time.sleep(1)
        print(f"Before any import, the service uses {memory.peaks['service'] / 1e6:.1f} MB.\n")
        columns = "Recording|Size|Ready after|Sent in|Service|yt-dlp|ffprobe|FFmpeg|Peak on disk"
        print(f"| {columns.replace('|', ' | ')} |\n{'| --- ' * 9}|")
        for kind in KINDS:
            print(f"| {' | '.join(measure(companion, memory, media, kind, minutes))} |", flush=True)
    finally:
        companion.process.terminate()
        companion.process.wait(10)
        server.shutdown()
        shutil.rmtree(workspace, ignore_errors=True)


if __name__ == "__main__":
    main()
