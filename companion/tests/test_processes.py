"""What every child process is subject to, whichever program it runs."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

from transcriber_companion import processes

HUNGRY = """
import time
taken = [b"x" * 2**20 for _ in range(1024)]
time.sleep(5)
print("survived")
"""


@pytest.mark.security
def test_a_process_cannot_use_up_the_memory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(processes, "MEMORY_BYTES", 512 * 1024**2)

    async def run() -> bytes:
        command = [sys.executable, "-c", HUNGRY]
        async with processes.confined_process(command, folder=tmp_path) as process:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=30)
            return output

    assert asyncio.run(run()) == b""
