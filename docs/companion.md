# The companion

The companion is an optional program for the user's own computer. It retrieves recordings that a web
page may not download by itself and hands them to the website, where they are transcribed like any
other file. [companion/README.md](../companion/README.md) explains how to install and use it. This
document explains how it works, how it is protected, and what has been tested.

- [What it is for](#what-it-is-for)
- [How it fits together](#how-it-fits-together)
- [Why it is built this way](#why-it-is-built-this-way)
- [What browsers allow](#what-browsers-allow)
- [Connecting](#connecting)
- [From a link to a transcript](#from-a-link-to-a-transcript)
- [Temporary storage](#temporary-storage)
- [Protocol](#protocol)
- [Security](#security)
- [What has been tested](#what-has-been-tested)
- [Versions and updates](#versions-and-updates)
- [Not included](#not-included)

## What it is for

A web page may only read a file from another website if that website allows it, and it cannot look
for the recording behind a page that merely plays it. A program on the user's computer has neither
limit. The companion uses that for three kinds of links:

| Source             | Links                                                                               |
| ------------------ | ----------------------------------------------------------------------------------- |
| Internet Archive   | Item pages with one recording, or the page of one file (`archive.org/details/…`)    |
| Wikimedia Commons  | File pages of audio and video (`commons.wikimedia.org/wiki/File:…`)                 |
| Direct media links | `https://` links to a file whose website does not let other websites read it (CORS) |

yt-dlp, which does the retrieving, knows well over a thousand websites. The companion supports only
the ones listed, which are tested and publish media for reuse, and refuses every other page. It is
not a download service: only the paired website can use it, and only to import one recording per
link.

**It is optional.** Files from the computer, direct links, transcription, and exports work without
it exactly as before. The website offers it under Import from URL and where a link needs it, and does
not look for it while files are being added.

**Users need permission** to retrieve and transcribe a recording, from its license, its owner, or
the law. The companion has no way around sign-ins, payments, regional limits, or copy protection:
such media is refused with an explanation. (yt-dlp would pretend to be in another country by itself;
the companion switches that off.)

## How it fits together

```text
 Browser                                                 The same computer
 ──────────────────────────────────────────────          ──────────────────────────────────────────
 Page                      Import worker                 Companion, http://127.0.0.1:28726
 Import from URL ──RPC──►  companion client ──HTTP────►  request guard: Host, Origin, session
 Queue item without        asks, then looks every          └ imports, two at a time, each with a
 media yet                 half second                       folder and processes of its own
                           downloads the audio ◄───────        ├ retrieval: yt-dlp ──https──► website
                             └ chunk by chunk                  └ preparation: ffprobe, ffmpeg
 Media worker, Whisper,
 editor, exports  ◄─────── private file system           temporary folder, emptied once fetched
```

| Part                                              | Responsible for                                                   |
| ------------------------------------------------- | ----------------------------------------------------------------- |
| `src/lib/companion`, in the import worker         | The protocol, following an import, downloading the audio          |
| `src/services/companion.ts`                       | Connecting, the session, and what is shown about it               |
| `src/services/import-manager.ts`                  | The queue's imports, whichever provider they use                  |
| `companion/…/security.py`, `pairing.py`           | Which requests are answered, pairing codes, sessions, rate limits |
| `companion/…/app.py`, `protocol.py`, `errors.py`  | Endpoints, messages, and error codes                              |
| `companion/…/imports.py`                          | Import jobs: their states, order, recovery, and expiry            |
| `companion/…/sources.py`, `addresses.py`          | Which links are accepted, and which addresses are public          |
| `companion/…/retrieval.py`, `retrieval_worker.py` | One recording with yt-dlp, in a process of its own                |
| `companion/…/guard.py`                            | What that process may do                                          |
| `companion/…/audio.py`                            | Getting the sound out of what was retrieved, with FFmpeg          |
| `companion/…/processes.py`                        | Starting, limiting, and ending child processes                    |
| `companion/…/workspace.py`                        | The temporary folder and its limits                               |

The companion does not transcribe. The queue receives a file, as from every other
[import provider](architecture.md#importing-from-links), and everything after that is unchanged:
one queue, one set of models, one history.

## Why it is built this way

| Option                                                 | Assessment                                                                                                                                                                         |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A local HTTP service the website talks to** (chosen) | Works from the published site in Chrome and Firefox, once the user allows it. The queue, history, and models stay where they are. Safari blocks it.                                |
| The companion serves its own copy of the site          | No browser restrictions, also in Safari. But it would be a second website to the browser, with its own queue, history, settings, and models, and a second copy to keep up to date. |
| `https://` with a certificate of its own               | Users would have to trust a certificate authority made by the companion, which weakens the security of everything else they open. Ruled out.                                       |
| A small window from the companion that passes messages | Worked in a test with WebKit, the engine of Safari. Needs a pop-up that stays open, and is one more page to protect. A possible later addition for Safari.                         |
| A browser extension with a native program              | Needs an extension for each browser and a program registered with it. Planned separately; see the [roadmap](roadmap.md).                                                           |
| Saving a file, which the user then adds                | Works in every browser and needs no permission. Included as the `fetch` command.                                                                                                   |
| Transcribing in the companion                          | Would duplicate the speech recognition, its models, and the queue without a need.                                                                                                  |

Python was chosen for yt-dlp, which is a Python library, runs on all three systems, and is updated
often: a new version only changes the lock file. The service is a small
[Starlette](https://starlette.dev) application on [Uvicorn](https://uvicorn.dev), and
[Pydantic](https://pydantic.dev/docs/validation/latest/get-started/) checks every message. Neither FFmpeg nor yt-dlp is part of
this repository.

## What browsers allow

An `https://` page that contacts a program on the same computer runs into several rules. They were
checked against their current documentation and then tried from the published site.

| Rule                                                                                                                                                                                                       | What follows from it                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Mixed content.** A secure page may not load anything over plain `http://`. Chrome and Firefox make an exception for `127.0.0.1`; Safari [does not](https://bugs.webkit.org/show_bug.cgi?id=171934).      | The companion needs no certificate, and is always addressed as `127.0.0.1`. In Safari, the website says that connecting is not possible there.                                                                                                                                                                                         |
| **[Local Network Access](https://wicg.github.io/local-network-access/).** The browser asks the user before a website may contact "other apps and services on this device" (permission `loopback-network`). | The browser asks when the user selects Connect companion, not before. A refusal is explained, with how to change it. This replaced Private Network Access, whose headers [should not be added](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access) any more; the companion does not send them. |
| **CORS.** A page may read an answer only if the server names the page's origin.                                                                                                                            | The companion names the one website that asked, if it is allowed. There is no `*`.                                                                                                                                                                                                                                                     |
| **Content security policy.** The site's own policy lists the hosts the page may contact.                                                                                                                   | It did not have to be widened. The requests come from the import worker, which already downloads from hosts nobody can list in advance, and to which a policy in the page's HTML does not apply.                                                                                                                                       |

Browsers do not have to keep treating workers this way: how the permission applies to them is not
fully specified yet. Should that change, the requests would move into the page and the policy would
have to name the companion's address.

### Results

Tested in December 2026 on Windows 11, with the page or its connection code at the origin
`https://quangshuynh.github.io`:

| Browser                               | Tested                                                                                                                                                                                                                                                                                                     | Result                                                                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Chrome 159                            | In a page of the published site, served by GitHub: this version's connection code, a companion started with `start.cmd`, and a recording from Wikimedia Commons, from pairing to the stored file. The permission was granted automatically there, and by hand with a test server in the companion's place. | Works. Without the permission, every request fails, and the website says so.                                             |
| Chrome 159, Chromium 159 (Playwright) | The complete interface at the production address, delivered from a local production build, with a real companion and real transcription.                                                                                                                                                                   | Works                                                                                                                    |
| Firefox 159 (Playwright)              | The same workflow, with the permission set beforehand. On the published site, the permission prompt and a request to a test server.                                                                                                                                                                        | Works. One of 17 runs of the test with several imports ended with a closed browser tab, for a reason that was not found. |
| WebKit 27.2 (Playwright, Windows)     | On the published site, requests from the page and from a worker to `127.0.0.1` and `localhost`.                                                                                                                                                                                                            | Blocked by the browser                                                                                                   |
| Edge                                  | Not tested. It is built on Chromium, like Chrome.                                                                                                                                                                                                                                                          | Expected to work                                                                                                         |
| Safari                                | Not tested. WebKit's result and its open bug report agree.                                                                                                                                                                                                                                                 | Expected not to work; use the [`fetch` command](../companion/README.md#safari) or another browser                        |

## Connecting

1. The user selects **Connect companion**. The website asks `/health` whether a companion is there
   and which protocol versions it speaks. This is where the browser asks for its permission.
2. The website asks to be paired. The companion shows an eight-character code in its own window,
   with the address of the website that asked.
3. The user types the code on the website, which exchanges it for a session token.

Being able to reach the port is therefore not enough. The code shows that whoever uses the website
can also read the companion's window, and wants the two to be connected.

- **Codes** come from a cryptographically secure generator (31 letters and digits that cannot be
  confused, about 40 bits). A code belongs to one website and one request, works once, for five
  minutes, and is discarded after five wrong entries.
- **Tokens** are 256 random bits. The companion keeps only a hash, in memory. A session belongs to
  the website that paired, and ends when the user disconnects, after 12 hours, or when the companion
  stops.
- **The website** keeps the token in the tab's session storage, so it survives a reload and is gone
  when the tab is closed. It is sent to nothing but the companion, and never becomes part of the
  history, an export, or a log. The website itself contains no secret.

**Looking for the companion** does not make the browser ask anything. While Import from URL is open,
the website looks for it only where the permission has already been granted. There is one exception:
a tab that was connected and then reloaded tries its session once, because Firefox does not tell
websites that access was allowed unless the user had it remember that.

## From a link to a transcript

| The queue shows         | What happens                                                                                              | Progress                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Connecting to companion | The website sends the link, with an id of its own for the import                                          |                                          |
| Waiting for companion   | Two imports run at a time; this one waits for its turn                                                    |                                          |
| Retrieving details      | yt-dlp looks up what the link leads to: title, creator, length, and files                                 |                                          |
| Retrieving audio        | One file is downloaded into the import's folder                                                           | Bytes, and the total if the website says |
| Preparing audio         | FFmpeg gets the sound out, if that is needed                                                              | Seconds of sound written                 |
| Transferring audio      | The website downloads the result into its private storage, then has the companion delete its copy         | Bytes of the known size                  |
| Validating media, …     | From here on, the item is like any other: it waits for its turn, is transcribed, and the next one follows |                                          |

Every number is measured. What is not known is shown as such, not estimated.

**Which file.** A page can offer several. An audio file is preferred to a video, one the browser can
decode to one that needs converting, and among those the best one, which on both supported websites
is the uploader's original (above 500 MB, a smaller one is preferred: Whisper hears no difference).
If there are only videos, the smallest will do, since only its sound is used.

**As little conversion as possible.** What was retrieved is inspected with ffprobe, not judged by its
name:

| What it is                                                         | What the website gets                                                                        |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Only sound, in a format browsers decode                            | The file itself                                                                              |
| A video whose sound browsers decode (AAC, MP3, Opus, Vorbis, FLAC) | That sound, copied out without encoding it again                                             |
| Anything else (AC-3, WMA, AIFF, …), or sound that starts late      | FLAC, which loses nothing. More than two channels become two, more than 48 kHz become 48 kHz |

Without FFmpeg, files the browser can read are handed over whole, videos included, and the others are
refused with a message that FFmpeg is needed.

**When something goes wrong.** Each import fails on its own, with a reason, while the rest of the
queue goes on.

- A download that broke off continues where it stopped, if it is still the same file.
- Four unanswered requests in a row, which takes a few seconds, count as a companion that is gone.
  The item then offers to connect again, and continues by itself once connected. Transcripts are not
  affected: a recording is transcribed only after all of it has arrived.
- If the companion was restarted, an interrupted import continues as well, after pairing again.
- Cancelling or removing an item ends the companion's processes and deletes its files on both sides.

**What is recorded.** The title becomes the transcript's heading and file name. Markdown and text
exports add the website's name and the creator below the source link; JSON adds the page's address,
the length, the codec, and how the sound was prepared. Email addresses that some archives give as
the uploader are left out. **Source link** in the export options leaves all of this out. Exports of
other files have not changed.

## Temporary storage

The companion writes to one folder, listed [in its README](../companion/README.md#temporary-files).
It creates that folder itself and marks it as its own; a folder with other files in it is refused.

```text
workspace/
  transcriber-companion-workspace   marks the folder as the companion's
  lock                              keeps a second companion out
  imports/
    3f0c…e1/                        one import; the name is random
      import.json                   its state, title, and public page, for a restart
      source.json                   recognizes a file that is continued later
      source.media(.part)           what is being retrieved
      audio.ogg                     the finished sound
```

| Moment                                   | What happens to an import's files                                            |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| The sound has been prepared              | The retrieved original is deleted, or renamed if it is what the website gets |
| The website has stored the audio         | It asks for the import to be deleted                                         |
| It was cancelled or removed              | Its processes end, then its folder is deleted                                |
| It failed for good                       | Its media is deleted; the reason stays until the website has read it         |
| It was interrupted                       | They are kept, so that a retry continues                                     |
| The website disconnects its last session | All of its imports are deleted                                               |
| Nobody asked about it for six hours      | Its processes end, then its folder is deleted                                |
| The companion starts after a crash       | Usable imports are picked up again, everything else in `imports` is deleted  |

There is never a full copy in memory: downloads, FFmpeg, and transfers work in pieces, and
[measurements](benchmarks.md#importing-through-the-companion) with three-hour recordings confirm it.

| Limit                             | Default  | Option              |
| --------------------------------- | -------- | ------------------- |
| One file, also after a conversion | 4 GB     | `--max-file-gb`     |
| Length of converted sound         | 48 hours |                     |
| Everything stored at a time       | 20 GB    | `--max-storage-gb`  |
| Disk space that is left free      | 1 GB     | `--keep-free-gb`    |
| Imports at a time                 | 2        | `--imports-at-once` |
| Imports known at a time           | 50       |                     |
| Interrupted or unfetched imports  | 6 hours  | `--retain-hours`    |
| A website stays connected         | 12 hours | `--session-hours`   |
| Memory of each child process      | 2 GB     |                     |

Space is checked before an import starts and every second while it is written.

## Protocol

JSON over HTTP at `http://127.0.0.1:28726`, or the port chosen with `--port`. The models are in
[`protocol.py`](../companion/src/transcriber_companion/protocol.py) and
[`protocol.ts`](../src/lib/companion/protocol.ts), and both sides are tested against the same
[examples](../companion/tests/contract.json). Times are milliseconds since 1970 and durations are
seconds, unless a name says otherwise. A value that is not known is `null`.

Every request needs the exact `Host`, the `Origin` of an allowed website, and, below `/v1` except for
pairing, `Authorization: Bearer <token>`. Bodies are JSON, sent as `application/json`, at most 16 KB,
and may contain only the fields listed. `/health` and `/ready` can also be asked by other programs on
the computer, without an origin.

| Request                                        | Answer                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /health`                                  | `service`, `version`, `protocol: {current, minimum}`. Keeps this form in every version               |
| `GET /ready`                                   | `ready`, `workspace`, `diskSpace`, `ytDlp`, `ffmpeg`, all true or false. Status 503 when not ready   |
| `POST /v1/pairing` `{}`                        | 201 `pairingId`, `expiresInSeconds`. The companion shows a code                                      |
| `POST /v1/pairing/confirm` `{pairingId, code}` | 201 `token`, `expiresAt`                                                                             |
| `GET /v1/capabilities`                         | `version`, `protocol`, `sessionExpiresAt`, `ytDlp` and `ffmpeg` with versions, `sources`, `limits`   |
| `DELETE /v1/session`                           | 204. Ends the session                                                                                |
| `PUT /v1/imports/{id}` `{url}`                 | 201, or 200 if this import is already known: asking again finds it, and restarts it if it had failed |
| `GET /v1/imports/{id}`                         | The import, as below                                                                                 |
| `GET /v1/imports/{id}/audio`                   | The finished audio. Supports `Range` with one range                                                  |
| `DELETE /v1/imports/{id}`                      | 204. Cancels the import and deletes its files                                                        |

The website chooses the ids (1 to 100 letters, digits, `_`, and `-`) and uses those of its queue
items. An import looks like this:

```json
{
  "id": "item_5b1f",
  "state": "ready",
  "progress": { "receivedBytes": 53227, "totalBytes": 53227, "preparedSeconds": null },
  "metadata": {
    "source": { "id": "wikimedia-commons", "name": "Wikimedia Commons", "kind": "page" },
    "title": "Kennedy berliner",
    "creator": "Bradipus",
    "webpageUrl": "https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg",
    "durationSeconds": 14.6
  },
  "audio": {
    "bytes": 53227,
    "contentType": "audio/ogg",
    "extension": "ogg",
    "container": "ogg",
    "codec": "vorbis",
    "durationSeconds": 14.6,
    "preparation": "original"
  },
  "error": null
}
```

`state` is `queued`, `checking`, `retrieving`, `preparing`, `ready`, or `failed`. `preparation` is
`original`, `extracted`, or `converted`.

A failure has the form
`{"error": {"code", "message", "retryable", "retryAfterSeconds", "attemptsLeft"}}`, and the same
object is the `error` of an import that failed. The website chooses its own words by the code.

| Status | Codes (`*` may work when tried again)                                                                                                                                                                                                                                |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid-request`                                                                                                                                                                                                                                                    |
| 401    | `not-paired`                                                                                                                                                                                                                                                         |
| 403    | `origin-refused`, `request-refused`, `pairing-code-wrong`                                                                                                                                                                                                            |
| 404    | `not-found`                                                                                                                                                                                                                                                          |
| 409    | `audio-not-ready`\*                                                                                                                                                                                                                                                  |
| 410    | `pairing-expired`                                                                                                                                                                                                                                                    |
| 413    | `request-too-large`                                                                                                                                                                                                                                                  |
| 421    | `host-refused`                                                                                                                                                                                                                                                       |
| 422    | `invalid-link`, `insecure-link`, `private-address`, `unsupported-source`, `not-media`, `several-recordings`, `live-stream`, `protected`, `sign-in-required`, `access-denied`, `unavailable`, `no-audio`, `file-too-large`, `ffmpeg-required`\*, `preparation-failed` |
| 429    | `rate-limited`\*, `too-many-imports`\*                                                                                                                                                                                                                               |
| 500    | `internal`\*                                                                                                                                                                                                                                                         |
| 502    | `unreachable`\*, `interrupted`\*, `retrieval-failed`\*                                                                                                                                                                                                               |
| 507    | `storage-full`\*                                                                                                                                                                                                                                                     |

Requests are limited by purpose, so that many of one kind do not use up what is meant for another: 60
in 30 seconds for `/health` and `/ready`, 5 a minute to start pairing, 10 a minute to confirm it, 30 a
minute with a token that is not valid, 100 new imports a minute, and 400 in 20 seconds for everything
else of a connected website. `Retry-After` says when to try again.

## Security

The companion connects a website to the user's computer, so it is built on the assumption that
other websites, the media it retrieves, and even its own website may misbehave.

### Threats and protections

| Threat                                                                          | Protection                                                                                                                                                                                                                                                         | Tested in                                                 |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Another website uses the companion                                              | The browser states where a request comes from (`Origin`), and pages cannot change that. Only the exact origins the companion was started with are answered. All others are refused, in a way that their pages cannot even read.                                    | `test_guard.py`                                           |
| The allowed website uses it without the user                                    | Before the user has typed the code from the companion's window, a website can only see that a companion is there, and ask for a code.                                                                                                                              | `test_pairing.py`                                         |
| DNS rebinding: a website's name suddenly leads to this computer                 | Requests must be addressed to `127.0.0.1` or `localhost`, with the right port. A rebound name arrives with the other website's name.                                                                                                                               | `test_guard.py`                                           |
| Cross-site request forgery with forms, images, or links                         | Such requests lack an allowed origin, the `cors` mode, the JSON type, or the token. No cookies are used, so a browser never adds authority by itself.                                                                                                              | `test_guard.py`, `test_pairing.py`                        |
| Guessing codes or tokens                                                        | Five entries a code, few codes a minute, 256-bit tokens, constant-time comparison. Guessing cannot slow down a connected website.                                                                                                                                  | `test_pairing.py`                                         |
| Old or leaked tokens                                                            | They expire, end with the companion, can be revoked by disconnecting, and work only for the website that paired.                                                                                                                                                   | `test_pairing.py`                                         |
| Other devices on the network                                                    | The companion listens on `127.0.0.1` only. There is no option to change that.                                                                                                                                                                                      | `test_guard.py`, `test_lifecycle.py`                      |
| Links to the router, devices at home, this computer, or cloud metadata services | Refused in the link, in every notation of an address. Then every single connection is checked by its numeric address at the moment it is made, so redirects and changing DNS answers do not get around it.                                                         | `test_sources.py`, `test_retrieval.py`                    |
| Redirects to insecure addresses, `file://`, and other schemes                   | Every request yt-dlp makes must be `https://`.                                                                                                                                                                                                                     | `test_sources.py`, `test_retrieval.py`                    |
| Shell or option injection                                                       | No shell is used. Programs are started with argument lists that contain only values the companion chose. The link reaches the retrieval process as JSON over its input, where other users of the computer cannot see it.                                           | `test_retrieval.py`, `test_audio.py`                      |
| Files that a website dropped into the folder the companion is started from      | Neither programs nor Python modules are ever taken from the current folder.                                                                                                                                                                                        | `test_tools.py`, every CI run                             |
| Path traversal                                                                  | Folder names are random, file names come from a fixed set, and ids, titles, and links never become part of a path. Links and junctions out of the folder are not followed.                                                                                         | `test_workspace.py`, `test_imports.py`                    |
| Deleting the user's files                                                       | Only folders that are named and placed like the companion's imports are deleted, and only in a folder with its marker and while it holds the lock.                                                                                                                 | `test_workspace.py`                                       |
| Media that refers to other files, such as playlists                             | FFmpeg may open files only, no network, and only container formats that hold their own media.                                                                                                                                                                      | `test_audio.py`                                           |
| A retrieval process that was misled                                             | It may connect to public addresses and write in its own folder. It cannot start programs, wait for connections, or change other files. It uses none of the user's cookies and passwords, no plugins or JavaScript, and only the one extractor the link belongs to. | `test_retrieval.py`                                       |
| Endless, huge, or compressed-to-explode downloads                               | Limits on size and length apply while downloading and converting. Child processes have a memory limit, and are ended when they get no further.                                                                                                                     | `test_retrieval.py`, `test_audio.py`, `test_processes.py` |
| Too many requests or imports                                                    | Rate limits, two imports at a time, 50 in total, an end to those nobody asks about any more, requests of at most 16 KB that have to arrive within ten seconds, and 64 connections, of which unused ones make room for new ones.                                    | `test_guard.py`, `test_imports.py`                        |
| A full disk                                                                     | Checked before and during an import, which stops before less than 1 GB is free.                                                                                                                                                                                    | `test_workspace.py`, `test_imports.py`                    |
| Programs that keep running                                                      | Cancelling ends a process together with everything it started. When the companion ends unexpectedly, so does the retrieval process, and on Windows FFmpeg as well.                                                                                                 | `test_retrieval.py`, `test_audio.py`                      |
| Logs and records that give something away                                       | Logs never contain links, titles, codes, or tokens. Of a link, only a hash is stored to recognize it, and for the supported websites the address of the public page.                                                                                               | `test_pairing.py`, `test_imports.py`                      |
| Too many rights                                                                 | The companion refuses to run as administrator or root.                                                                                                                                                                                                             | `test_lifecycle.py`                                       |
| Tampered packages                                                               | The start script installs exact versions and compares checksums. Nothing updates itself.                                                                                                                                                                           | Every CI run                                              |

`pytest -m security` runs the tests written for these threats.

### What it does not protect against

- **Programs that already run on the computer.** Another program of the same user can read the
  temporary folder and the companion's window, and can claim to be any website. It could also take
  the port before the companion does. The companion then says that the port is in use and does not
  start, but the website cannot tell the two apart: the other program would learn the links that are
  imported, and could answer with any file. The website treats that file like every download, as
  untrusted.
- **Other people logged in to the same computer** can reach `127.0.0.1` as well. They can see that a
  companion is running and which version, make it show pairing codes, and keep it so busy that it does
  not answer or nobody can pair. They cannot read its files, and cannot connect without a code from its
  window. They could get one by taking the port first: the companion then has to be started on another
  port, and a code that is entered while the website still uses the old port goes to their program. The
  message about the port therefore asks to change it on the website before connecting.
- **Other pages of the same website address.** For browsers, `https://quangshuynh.github.io` is one
  website, whatever projects are published below it. All of them share its permission to contact the
  companion and may ask to be paired, and one that is opened in a connected tab could read its
  session. They can also read what Transcriber stores in the browser, such as saved transcripts. This
  cannot be prevented from within a page. Only the owner of the address can publish there, so it
  matters if one of those projects has a flaw or is taken over. The way out is an address that
  Transcriber has to itself; [the roadmap](roadmap.md#an-address-of-its-own) compares free ones.
- **Devices at home with a public IPv6 address** look like any other server on the internet. A link
  could make the companion open a connection to one, but it reads nothing unless the device has a valid
  certificate for the name in the link.
- **Flaws in yt-dlp and FFmpeg.** Both process data from the internet with the user's rights. The
  limits on the retrieval process are set from within, by a hook in Python. They hold when yt-dlp is
  misled, but are not a sandbox for hostile code. They begin after yt-dlp has set itself up and
  before it contacts anyone; during that setup, Python may run a system command to find out the
  version of Windows. FFmpeg is limited only by its options, its folder, and its memory. Keep both up
  to date.
- **macOS** cannot limit the memory of a child process by itself. The companion looks at it ten times
  a second instead and ends a process above the limit, so one can use more for a moment.
- **After a crash on macOS or Linux**, an FFmpeg run that had begun goes on to the end of its file.
  The result is not used.
- **The website a link leads to** learns the user's internet address, as with any download, and that
  the companion is asking: requests are signed
  `Transcriber-Companion/2.1.0 (https://github.com/quangshuynh/transcriber) yt-dlp/…`. This is the
  same for everyone and names no person.

### What can get in the way

- Some VPN and proxy programs answer every name with a made-up address, such as 198.18.0.1. The
  companion cannot tell where such a connection would lead and refuses it.
- The system's proxy settings are not used. Behind a proxy, the companion could not see where a
  connection leads.
- Websites are verified with the certificates that come with the companion (certifi). Networks that
  inspect encrypted traffic with a certificate of their own do not work.

## What has been tested

| System                    | How                                                                                                                               | Result |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Windows 11                | Installed with `start.cmd`. All companion tests, the real websites, and complete imports in the browser (Python 3.14, FFmpeg 8.1) | Works  |
| Debian 13 (container)     | Installed with `start.sh`. All companion tests (Python 3.12, FFmpeg 7.1)                                                          | Works  |
| Fedora 45 (container)     | Installed with `start.sh`. All companion tests (Python 3.15, FFmpeg 9.0)                                                          | Works  |
| macOS 26 on Apple silicon | CI: installed with `start.sh`, all companion tests (Python 3.15, FFmpeg 9.1). Not tried by hand or with a browser                 | Works  |
| Ubuntu 26.04              | CI: installed with `start.sh`, all companion tests (Python 3.11 and 3.15, FFmpeg 8.0), and complete imports in the browser        | Works  |
| Windows Server 2025       | CI: installed with `start.cmd` (Python 3.15), all companion tests (Python 3.13, FFmpeg 9.1)                                       | Works  |

CI repeats its part for [every change](https://github.com/quangshuynh/transcriber/actions/workflows/ci.yml).

Whether a real page still works depends on its website. `pytest -m live` tries the supported ones: a
recording each from Wikimedia Commons and the Internet Archive, and pages that have none. It last
passed in December 2026 with yt-dlp 2026.12.12. It is not part of CI, which does not retrieve media
from the internet.

**From a link to a transcript, for real.** With the interface at the production address, the installed
Chrome, and the real website, the recording
[Kennedy berliner](https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg) (15 seconds, public
domain) was retrieved in under two seconds, transcribed with a model from Hugging Face, and
downloaded as Markdown. The browser contacted the site, the companion, and Hugging Face, and nothing
else; the companion's folder was empty afterwards. The same path, with a recording from this
repository instead of a website, is one of the browser tests in
[`companion.spec.ts`](../tests/e2e/companion.spec.ts).

## Versions and updates

- **The companion** has a version of its own, such as 2.1.0, which the website shows.
- **The protocol** has a number. Each side states the newest one it speaks and the oldest one it still
  understands, and they work together if these ranges overlap. Otherwise the website says which of
  the two has to be updated. Everything that does not need the companion goes on working.
- `/health` keeps its form in every version, so that this can always be found out.
- Requests with a new field need a new protocol version, because the companion refuses fields it does
  not know. The website ignores fields it does not know, and shows the companion's own words for
  error codes it does not know. A code never changes its meaning.

**The companion never updates itself**, and neither downloads nor runs anything on its own. Users
[update their copy](../companion/README.md#update), and the start script then installs the versions
that belong to it. yt-dlp matters most, since websites change often. How maintainers update it is
described [in the README](../companion/README.md#updating-dependencies). CI installs from the same
lock file.

## Not included

This version is a foundation with a few verified sources. Not included, and not promised, are other
platforms, playlists and channels, captions, a graphical interface, installers, and automatic
updates. The [roadmap](roadmap.md) lists what may come.
