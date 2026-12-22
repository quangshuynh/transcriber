"""What every child process is subject to, whichever program it runs."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

import pytest

from transcriber_companion import processes

HUNGRY = """
import time
taken = [b"x" * 2**20 for _ in range(1024)]
time.sleep(5)
print("survived")
"""

LAUNCHER = """
import subprocess, sys
child = '''
try:
    bytes(2**30)
    print("unlimited", end="")
except MemoryError:
    print("limited", end="")
'''
print(subprocess.run([sys.executable, "-c", child], capture_output=True, text=True).stdout, end="")
"""


def output_of(program: str, folder: Path) -> str:
    async def run() -> bytes:
        command = [sys.executable, "-c", program]
        async with processes.confined_process(command, folder=folder) as process:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=30)
            return output

    return asyncio.run(run()).decode()


@pytest.mark.security
def test_a_process_cannot_use_up_the_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(processes, "MEMORY_BYTES", 512 * 1024**2)
    assert output_of(HUNGRY, tmp_path) == ""


@pytest.mark.security
@pytest.mark.skipif(sys.platform != "win32", reason="Elsewhere, limits follow the first process.")
def test_a_process_cannot_start_others_before_it_is_limited(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The python.exe of an environment does nothing but that: the real one is its child."""
    start = asyncio.create_subprocess_exec

    async def on_a_busy_computer(*command: str, **options: Any) -> asyncio.subprocess.Process:
        process = await start(*command, **options)
        await asyncio.sleep(1)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", on_a_busy_computer)
    monkeypatch.setattr(processes, "MEMORY_BYTES", 512 * 1024**2)
    assert output_of(LAUNCHER, tmp_path) == "limited"
