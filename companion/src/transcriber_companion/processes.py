"""Child processes: argument lists only, a minimal environment, and reliable termination."""

from __future__ import annotations

import os
import subprocess
import sys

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


def creation_flags() -> int:
    """Keeps children out of the console: no window, and no Ctrl+C meant for the companion."""
    if sys.platform == "win32":
        return subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    return 0
