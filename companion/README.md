# Transcriber companion

An optional program for your own computer. It lets [Transcriber](../README.md) import recordings
that a web page may not download by itself: it retrieves the media, takes out the sound, and hands
that to the website in your browser. Transcribing still happens in the browser.

**You do not need it** to transcribe files from your computer, or for links that already work under
Import from URL. Nothing about the website changes when the companion is not there.

Only import recordings you are allowed to download and transcribe.

## What it can import

| Source            | Links                                                             |
| ----------------- | ----------------------------------------------------------------- |
| Internet Archive  | Item pages with one recording: `https://archive.org/details/…`    |
| Wikimedia Commons | File pages: `https://commons.wikimedia.org/wiki/File:…`           |
| Media files       | Direct `https://` links to a file, on servers a page cannot reach |

It retrieves one recording per link. It does not open YouTube or any other website, playlists,
channels, live streams, copy-protected media, or anything that needs a sign-in or a payment. It has
no option to work around such limits, and never uses your cookies or accounts.

## Requirements

- Windows, macOS, or Linux, and a current **Chrome, Edge, or Firefox**. Safari cannot connect; see
  [Safari](#safari). [Which of these have been tested](../docs/companion.md#what-has-been-tested) is
  listed separately.
- [Python](https://www.python.org/downloads/) 3.11 or newer.
- [FFmpeg](https://ffmpeg.org/download.html), recommended. Without it, files your browser can read
  still work, but whole videos are handed over instead of only their sound, and other formats (AVI,
  Windows Media, AIFF, and so on) cannot be imported.

| System                             | Install both                                                            |
| ---------------------------------- | ----------------------------------------------------------------------- |
| Windows                            | `winget install Python.Python.3.13 Gyan.FFmpeg`, then open a new window |
| macOS, with [Homebrew][brew]       | `brew install python ffmpeg`                                            |
| Debian 12, Ubuntu 24.04, and newer | `sudo apt install python3 python3-venv ffmpeg`                          |
| Fedora                             | `sudo dnf install python3 ffmpeg-free`                                  |

[brew]: https://brew.sh

## Install and start

1. Get a copy of this repository: `git clone https://github.com/quangshuynh/transcriber`, or on
   GitHub choose **Code**, **Download ZIP**, and unpack it.
2. Start the companion from the `companion` folder:
   - **Windows:** double-click `start.cmd`.
   - **macOS and Linux:** run `./start.sh` in a terminal.

The first start installs the companion into the folder `companion/.venv`, which takes about a
minute. It downloads about 10 MB from [pypi.org](https://pypi.org), in the exact versions listed in
[`requirements.lock`](requirements.lock), and checks every file against its checksum. Nothing is
installed anywhere else, and administrator rights are neither needed nor accepted.

The window then shows the address the companion listens on. Leave it open while you import.
**Ctrl+C** stops the companion.

```text
Transcriber companion 2.1.0

  Address    http://127.0.0.1:28726 (this computer only)
  Websites   https://quangshuynh.github.io
  yt-dlp     2026.12.12
  FFmpeg     8.1.2
  Workspace  C:\Users\you\AppData\Local\Transcriber Companion\workspace
```

## Connect the website

1. Open [Transcriber](https://quangshuynh.github.io/transcriber/), choose **Import from URL**, and
   select **Connect companion**.
2. Your browser asks whether the site may access other apps and services on this device. Choose
   **Allow**. Browsers ask this before a website may talk to a program on your computer. Firefox
   asks again the next day, unless you tick **Remember my choice for this site**.
3. The companion's window shows a code. Type it on the website.

![The website asks for the code that the companion shows](../docs/screenshots/companion-connect-light.png)

The code proves that you are sitting at this computer and want this website to connect. The
connection lasts until you choose **Disconnect**, close the browser tab, or stop the companion, and
12 hours at most.

Then paste a link. Each import appears in the queue with its progress, and is transcribed like any
other file. The website deletes the companion's copy as soon as it has its own.

## Safari

Safari does not let websites talk to programs on the same computer. The companion can save the audio
to a file instead, which you then add with **Upload files**:

```sh
./start.sh fetch --output lecture
```

It asks for the link and saves, for example, `lecture.ogg`. This works on every system, and with any
browser.

## Options

`start.cmd` and `start.sh` pass options on to the companion. `--help` lists all of them.

| Command or option     | What it does                                                             |
| --------------------- | ------------------------------------------------------------------------ |
| `check`               | Shows versions, whether FFmpeg was found, and whether the port is free   |
| `clean`               | Deletes all temporary files                                              |
| `fetch --output FILE` | Saves the audio of one link to a file                                    |
| `--port 28726`        | The port. Enter the same one [on the website](#the-port)                 |
| `--workspace FOLDER`  | Another folder for temporary files. It must be empty or not exist yet    |
| `--ffmpeg PATH`       | Where FFmpeg is, when it is not found by itself                          |
| `--imports-at-once 2` | 1 to 4                                                                   |
| `--max-file-gb 4`     | The largest file it retrieves                                            |
| `--max-storage-gb 20` | The most it stores at any time                                           |
| `--keep-free-gb 1`    | Disk space it never uses                                                 |
| `--retain-hours 6`    | How long unfinished or unfetched imports are kept                        |
| `--session-hours 12`  | How long a website stays connected                                       |
| `--log-level info`    | More detail. Logs never contain links, titles, or codes                  |
| `--origin URL`        | A website that may connect instead, such as your own copy of Transcriber |

## Temporary files

Imports are stored in one folder, which `check` shows:

- **Windows:** `%LOCALAPPDATA%\Transcriber Companion\workspace`
- **macOS:** `~/Library/Caches/transcriber-companion`
- **Linux:** `~/.cache/transcriber-companion`

An import's files are deleted when the website has fetched them, when you remove or cancel the
import, when you disconnect, or after 6 hours. The companion never deletes anything else.

## Update

The companion never updates itself. Get a new copy of this repository (`git pull`, or download it
again) and start it: it notices the change and installs the versions that belong to it. Websites
change often, so a link that used to work may need a newer version.

The website tells you when your companion is too old for it, and keeps working without it.

## Uninstall

1. `start.cmd clean` or `./start.sh clean` deletes the temporary files.
2. Delete the copy of the repository. Everything that was installed is inside it.
3. The temporary files' folder above is now almost empty, and can be deleted as well.

## Troubleshooting

**The website cannot find the companion.**

- Is its window open, and does it show an address? If it shows an error, that says what to do.
- Do both use the same [port](#the-port)?
- Did you once choose **Block**? Select the icon to the left of the address. Chrome lists the
  permission as **Apps on device**, Firefox as **Access this device**. Allow it, or remove the entry,
  then reload the page.
- Company-managed browsers may forbid this access altogether.
- Browser extensions that block requests to the local network also block the companion.

<a id="the-port"></a>**“Port 28726 is in use.”** The companion may already be running in another
window. Otherwise start it with `--port 28800`, for example, and enter that number on the website
before you connect: it is at the end of **Import from URL**, under **Set up the companion**.

**“This link leads to a private network, which the companion never opens.”** The companion only opens
public addresses. Some VPN and proxy programs answer every name with a made-up address, such as
198.18.0.1; the companion then refuses all links until that is switched off. It does not use the
system's proxy settings.

**“This media has to be converted first, and the companion needs FFmpeg for that.”** Install FFmpeg,
then restart the companion. If `check` does not find it, pass its path with `--ffmpeg`.

**“The website did not deliver this media,”** for links that used to work. [Update](#update) first.

**“The companion does not need administrator or root rights.”** Start it from a normal window.

**Windows says it does not know `start.cmd`.** In PowerShell, write `.\start.cmd`.

## Privacy and security

- The companion listens on this computer only, at `127.0.0.1`. Other devices cannot reach it.
- It answers one website, and that only after you typed the code from its window.
- It contacts the website a link leads to, and no one else. That website sees your internet address,
  as with any download, and that Transcriber's companion is asking. For questions, it finds the address
  of this project there, and nothing about you.
- Nothing is sent to the makers of Transcriber, and there are no statistics.

[docs/companion.md](../docs/companion.md) explains how this is enforced, what the companion does not
protect against, and the protocol it speaks.

## Development

The checks need [the development packages](requirements-dev.lock). They get an environment of their
own, because the start script manages `.venv`:

```sh
python -m venv .venv-dev
source .venv-dev/bin/activate       # Windows: .venv-dev\Scripts\activate
python -m pip install --require-hashes -r requirements-dev.lock
python -m pip install --no-deps --no-build-isolation --editable .
```

Then, in this folder:

```sh
ruff check .
ruff format --check .
mypy
pytest                  # everything that needs no internet
pytest -m security      # the threat model's regression tests
pytest -m live          # the real websites; run this after updating yt-dlp
```

Without FFmpeg, the tests that need it are skipped.

To use the companion with a copy of the site on your computer, allow its address:
`./start.sh --origin http://localhost:5173`.

### Updating dependencies

`pyproject.toml` lists what the companion needs. The lock files pin the exact versions and their
checksums for every supported system, and are written by [uv](https://docs.astral.sh/uv/):

```sh
export UV_CUSTOM_COMPILE_COMMAND="see README.md, Updating dependencies"
uv pip compile -q --upgrade pyproject.toml requirements-build.in --universal --generate-hashes \
  --python-version 3.11 -o requirements.lock
uv pip compile -q --upgrade pyproject.toml requirements-build.in --group dev -c requirements.lock \
  --universal --generate-hashes --python-version 3.11 -o requirements-dev.lock
```

To update only yt-dlp, which matters most, replace `--upgrade` with `--upgrade-package yt-dlp`.
Then read its release notes, run all checks above including `pytest -m live`, and raise the
companion's version in `src/transcriber_companion/__init__.py`.
