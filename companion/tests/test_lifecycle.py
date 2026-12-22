"""Starting and stopping, in a process of its own like in real use."""

import http.client
import json
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

from support import Running, config_for, running, start
from transcriber_companion import __version__, server
from transcriber_companion.cli import main
from transcriber_companion.server import StartError, bind_loopback


def launch(tmp_path: Path, *options: str) -> "subprocess.Popen[str]":
    command = [
        sys.executable,
        "-m",
        "transcriber_companion",
        "run",
        "--port",
        "0",
        "--allow-elevated",
    ]
    flags = 0
    if sys.platform == "win32":  # So that the interrupt below reaches the companion alone.
        flags = subprocess.CREATE_NEW_PROCESS_GROUP
    return subprocess.Popen(
        [*command, "--workspace", str(tmp_path / "workspace"), *options],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        creationflags=flags,
    )


def port_of(process: "subprocess.Popen[str]") -> int:
    assert process.stdout is not None
    for line in process.stdout:
        if found := re.search(r"http://127\.0\.0\.1:(\d+)", line):
            return int(found.group(1))
    raise AssertionError("the companion did not say where it is listening")


def health_of(port: int) -> dict[str, object]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        for _ in range(100):
            try:
                connection.request("GET", "/health")
                health: dict[str, object] = json.loads(connection.getresponse().read())
                return health
            except OSError:
                connection.close()
                time.sleep(0.05)
        raise AssertionError("the companion did not answer")
    finally:
        connection.close()


def interrupt(process: "subprocess.Popen[str]") -> None:
    if sys.platform == "win32":
        process.send_signal(signal.CTRL_BREAK_EVENT)
    else:
        process.send_signal(signal.SIGINT)


def test_it_starts_answers_and_stops_cleanly(tmp_path: Path) -> None:
    process = launch(tmp_path)
    try:
        port = port_of(process)
        assert health_of(port)["version"] == __version__
        interrupt(process)
        output, _ = process.communicate(timeout=20)
    finally:
        process.kill()
        process.communicate()
    assert "Traceback" not in output
    if sys.platform != "win32":  # Windows reports the console event itself as the exit code.
        assert process.returncode == 0
        assert "The companion has stopped." in output


def test_readiness_covers_the_workspace_and_tools(companion: Running) -> None:
    readiness = companion.browser().get("/ready")
    assert readiness.status_code == 200
    body = readiness.json()
    assert body["ready"] is body["workspace"] is body["diskSpace"] is body["ytDlp"] is True
    assert isinstance(body["ffmpeg"], bool)


def test_it_is_not_ready_without_disk_space(tmp_path: Path) -> None:
    with running(config_for(tmp_path, min_free_bytes=2**62)) as companion:
        response = companion.browser().get("/ready")
        assert response.status_code == 503
        assert response.json()["diskSpace"] is False
        assert companion.browser().get("/health").status_code == 200


def test_a_port_in_use_is_explained_and_never_shared(tmp_path: Path) -> None:
    with running(config_for(tmp_path)) as first:
        port = first.notifier.port
        with pytest.raises(StartError, match=f"Port {port} is in use") as refused:
            start(config_for(tmp_path / "second", port=port))
        # Otherwise the code could end up with whatever holds the port.
        assert "website before you connect" in str(refused.value)
        with pytest.raises(StartError):
            bind_loopback(port)
    bind_loopback(port).close()


def test_it_refuses_to_run_elevated(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr("transcriber_companion.cli.running_elevated", lambda: True)
    monkeypatch.setattr("transcriber_companion.cli.serve", lambda *_: pytest.fail("it started"))
    assert main(["run"]) == 2
    assert "does not need administrator" in capsys.readouterr().err
    assert isinstance(server.running_elevated(), bool)


@pytest.mark.parametrize(
    ("arguments", "message"),
    [
        (["run", "--origin", "*"], "not a website origin"),
        (["--origin", "http://example.com"], "Only https:// websites"),
        (["run", "--port", "80"], "1024 to 65535"),
        (["run", "--dev-media-host", "example.com:80"], "not a local test server"),
    ],
)
def test_bad_options_are_explained(
    arguments: list[str], message: str, capsys: pytest.CaptureFixture[str]
) -> None:
    assert main([*arguments]) == 2
    assert message in capsys.readouterr().err


def test_there_is_no_option_to_listen_elsewhere(capsys: pytest.CaptureFixture[str]) -> None:
    for option in ("--host", "--bind", "--address"):
        with pytest.raises(SystemExit):
            main(["run", option, "0.0.0.0"])
    capsys.readouterr()


def test_check_reports_the_installation(capsys: pytest.CaptureFixture[str], tmp_path: Path) -> None:
    free = bind_loopback(0)
    port = free.getsockname()[1]
    free.close()
    assert main(["check", "--port", str(port), "--workspace", str(tmp_path / "new" / "deep")]) == 0
    output = capsys.readouterr().out
    assert __version__ in output
    assert "yt-dlp" in output
    assert not (tmp_path / "new").exists()
