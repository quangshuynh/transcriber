"""Installs the companion into the .venv folder beside this file, then starts it.

Run it through start.cmd on Windows or start.sh on macOS and Linux. It needs nothing but Python.
Packages come from pypi.org, in exactly the versions listed in requirements.lock, and are refused
when their checksums differ. Later starts only install again after you updated your copy of the
companion. To undo everything, delete the .venv folder.
"""

import hashlib
import importlib.util
import os
import subprocess
import sys
import venv
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENVIRONMENT = HERE / ".venv"
INSTALLED = ENVIRONMENT / "transcriber-companion-installed"


def version_of_this_copy() -> str:
    """Changes whenever the companion, its dependencies, or Python itself was updated."""
    digest = hashlib.sha256(sys.version.encode())
    files = [HERE / "pyproject.toml", HERE / "requirements.lock", *HERE.glob("src/**/*.py")]
    for file in sorted(files):
        digest.update(file.read_bytes())
    return digest.hexdigest()


def run_module(python: Path, name: str) -> list[str]:
    # Without -P, Python would prefer modules from the folder this was started in. That may be full
    # of downloads, and none of them may run just because of its name.
    return [str(python), "-P", "-m", name]


def install(python: Path) -> None:
    print(f"Installing the companion into {ENVIRONMENT}")
    print("This downloads about 10 MB from pypi.org, once per version.", flush=True)
    if not INSTALLED.is_file() or not python.exists():
        venv.create(ENVIRONMENT, with_pip=True)
    # Without its cache, pip leaves nothing behind outside this folder.
    pip = [*run_module(python, "pip"), "--disable-pip-version-check", "--no-cache-dir", "install"]
    pip.append("--quiet")
    locked = ["--require-hashes", "--only-binary", ":all:", "-r", str(HERE / "requirements.lock")]
    subprocess.run([*pip, *locked], check=True)
    own = ["--no-deps", "--no-build-isolation", "--no-index", "--force-reinstall", str(HERE)]
    subprocess.run([*pip, *own], check=True)


def main() -> int:
    if sys.version_info < (3, 11):
        print("The companion needs Python 3.11 or newer: https://www.python.org/downloads/")
        return 1
    if importlib.util.find_spec("ensurepip") is None:
        print("This Python cannot create environments. On Debian and Ubuntu, this adds it:")
        print("  sudo apt install python3-venv")
        return 1
    folder, name = ("Scripts", "python.exe") if os.name == "nt" else ("bin", "python")
    python = ENVIRONMENT / folder / name
    current = version_of_this_copy()
    if not INSTALLED.is_file() or INSTALLED.read_text(encoding="utf-8") != current:
        try:
            install(python)
        except (OSError, subprocess.CalledProcessError) as error:
            print(f"The installation did not finish: {error}", file=sys.stderr)
            return 1
        INSTALLED.write_text(current, encoding="utf-8")

    command = [*run_module(python, "transcriber_companion"), *sys.argv[1:]]
    if os.name != "nt":
        os.execv(command[0], command)
    process = subprocess.Popen(command)
    while True:
        try:
            return process.wait()
        except KeyboardInterrupt:
            continue  # The companion received Ctrl+C as well, and is stopping.


if __name__ == "__main__":
    sys.exit(main())
