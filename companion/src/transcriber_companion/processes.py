"""Child processes: argument lists only, a minimal environment, limited memory, and a sure end.

The companion starts exactly three programs: its own retrieval process, ffprobe, and ffmpeg. All of
them work on data from the internet, so each runs in one import's folder with nothing it does not
need, and ends together with everything it may have started.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys
from collections.abc import AsyncIterator, Sequence
from pathlib import Path

from .logs import get_logger

log = get_logger("processes")

MEMORY_BYTES = 2 * 1024**3
"""Far more than any of them needs. Stops a file made to exhaust the computer's memory."""

MEMORY_CHECK_SECONDS = 0.1
"""How often macOS is asked what a process uses. The other systems keep to the limit themselves."""

_KEPT_VARIABLES = (
    "PATH",
    "TMPDIR",
    "TEMP",
    "TMP",
    "HOME",
    "LANG",
    "LC_ALL",
    # Windows cannot start programs or open network connections without these.
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "PATHEXT",
    "USERPROFILE",
)


def child_environment() -> dict[str, str]:
    """Only what programs need to run: no proxies, credentials, or Python settings."""
    environment = {name: os.environ[name] for name in _KEPT_VARIABLES if name in os.environ}
    # yt-dlp plugins are arbitrary code from the user's folders; the companion never loads them.
    environment["YTDLP_NO_PLUGINS"] = "1"
    return environment


def creation_flags(*, suspended: bool = False) -> int:
    """Keeps children out of the console: no window, and no Ctrl+C meant for the companion."""
    if sys.platform == "win32":
        flags = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
        return flags | _CREATE_SUSPENDED if suspended else flags
    return 0


if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel32.CreateJobObjectW.argtypes = (wintypes.LPVOID, wintypes.LPCWSTR)
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    _kernel32.AssignProcessToJobObject.argtypes = (wintypes.HANDLE, wintypes.HANDLE)
    _kernel32.SetInformationJobObject.argtypes = (
        wintypes.HANDLE,
        ctypes.c_int,
        wintypes.LPVOID,
        wintypes.DWORD,
    )
    _kernel32.TerminateJobObject.argtypes = (wintypes.HANDLE, wintypes.UINT)
    _kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    _ntdll = ctypes.WinDLL("ntdll")
    _ntdll.NtResumeProcess.argtypes = (wintypes.HANDLE,)

    _CREATE_SUSPENDED = 0x0004
    _PROCESS_TERMINATE, _PROCESS_SET_QUOTA, _PROCESS_SUSPEND_RESUME = 0x0001, 0x0100, 0x0800
    _LIMIT_JOB_MEMORY, _LIMIT_KILL_ON_JOB_CLOSE = 0x0200, 0x2000
    _EXTENDED_LIMIT_INFORMATION = 9

    class _BasicLimits(ctypes.Structure):
        _fields_ = (
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        )

    class _ExtendedLimits(ctypes.Structure):
        _fields_ = (
            ("BasicLimitInformation", _BasicLimits),
            ("IoInfo", ctypes.c_uint64 * 6),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        )

    class ProcessTree:
        """A job object: Windows ends every process in it at once, also if the companion crashes.

        The first one is started suspended and set going here, once it is in the job. It could
        otherwise start another one before that, which would then not belong to the job. The
        ``python.exe`` of a virtual environment does so: it only starts the real one.
        """

        def __init__(self, process: asyncio.subprocess.Process, memory: int) -> None:
            limits = _ExtendedLimits()
            limits.BasicLimitInformation.LimitFlags = _LIMIT_KILL_ON_JOB_CLOSE | _LIMIT_JOB_MEMORY
            limits.JobMemoryLimit = memory
            self._job = _kernel32.CreateJobObjectW(None, None)
            access = _PROCESS_TERMINATE | _PROCESS_SET_QUOTA | _PROCESS_SUSPEND_RESUME
            handle = _kernel32.OpenProcess(access, False, process.pid)
            confined = _kernel32.SetInformationJobObject(
                self._job, _EXTENDED_LIMIT_INFORMATION, ctypes.byref(limits), ctypes.sizeof(limits)
            ) and _kernel32.AssignProcessToJobObject(self._job, handle)
            if not confined:
                # The companion runs somewhere that forbids this. The process can still be stopped
                # by itself; only the shared end and the memory limit are lost.
                log.warning("A process runs without limits (error %d)", ctypes.get_last_error())
            # Should this ever fail, the process says nothing and is ended for that.
            _ntdll.NtResumeProcess(handle)
            _kernel32.CloseHandle(handle)

        def kill(self) -> None:
            _kernel32.TerminateJobObject(self._job, 1)

        def close(self) -> None:
            _kernel32.CloseHandle(self._job)

else:

    class ProcessTree:
        """A session of its own, whose processes can be signaled together."""

        def __init__(self, process: asyncio.subprocess.Process, memory: int) -> None:
            self._process = process
            self._watch: asyncio.Task[None] | None = None
            if sys.platform == "linux":
                import resource

                with contextlib.suppress(OSError):
                    resource.prlimit(process.pid, resource.RLIMIT_AS, (memory, memory))
            elif sys.platform == "darwin":
                self._watch = asyncio.create_task(_keep_within(memory, process, self))

        def kill(self) -> None:
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(self._process.pid, signal.SIGKILL)

        def close(self) -> None:
            if self._watch is not None:
                self._watch.cancel()


if sys.platform == "darwin":
    import ctypes

    _libsystem = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    _libsystem.proc_pid_rusage.argtypes = (ctypes.c_int, ctypes.c_int, ctypes.c_void_p)

    class _Usage(ctypes.Structure):
        """``rusage_info_v0`` in macOS's ``sys/resource.h``."""

        _fields_ = (
            ("uuid", ctypes.c_uint8 * 16),
            ("times_and_counts", ctypes.c_uint64 * 5),
            ("wired_size", ctypes.c_uint64),
            ("resident_size", ctypes.c_uint64),
            ("phys_footprint", ctypes.c_uint64),
            ("start_and_exit", ctypes.c_uint64 * 2),
        )

    async def _keep_within(
        memory: int, process: asyncio.subprocess.Process, tree: ProcessTree
    ) -> None:
        """Ends a process that uses too much memory, by what Activity Monitor shows for it.

        macOS has no limit to set from outside, and refuses one below what a process has reserved,
        which is always a lot.
        """
        usage = _Usage()
        while process.returncode is None:
            _libsystem.proc_pid_rusage(process.pid, 0, ctypes.byref(usage))
            if usage.phys_footprint > memory:
                log.warning("A process used too much memory")
                tree.kill()
                return
            await asyncio.sleep(MEMORY_CHECK_SECONDS)


async def _end(process: asyncio.subprocess.Process, tree: ProcessTree) -> None:
    if process.returncode is None:
        tree.kill()
        with contextlib.suppress(ProcessLookupError):
            process.kill()
    if process.stdin is not None:
        process.stdin.close()
    try:
        # Reads what is left as well, which lets asyncio close the pipes.
        await asyncio.wait_for(process.communicate(), timeout=10)
    except TimeoutError:
        log.warning("A process did not end in time")
    finally:
        tree.close()


@contextlib.asynccontextmanager
async def confined_process(
    command: Sequence[str], *, folder: Path, stdin: bytes | None = None
) -> AsyncIterator[asyncio.subprocess.Process]:
    """Runs a program inside one import's folder. Leaving the block ends it, however that happens.

    What it prints to standard output is the caller's to read. Its error output is dropped: it can
    quote links and titles, which do not belong in a log.
    """
    process = await asyncio.create_subprocess_exec(
        *command,
        cwd=folder,
        env=child_environment(),
        stdin=subprocess.DEVNULL if stdin is None else subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        creationflags=creation_flags(suspended=True),
        start_new_session=sys.platform != "win32",
    )
    tree = ProcessTree(process, MEMORY_BYTES)
    try:
        if process.stdin is not None and stdin is not None:
            with contextlib.suppress(ConnectionError):  # It has already ended: its output says why.
                process.stdin.write(stdin)
                await process.stdin.drain()
        yield process
    finally:
        await _end(process, tree)
