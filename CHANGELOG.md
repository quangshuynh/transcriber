# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [2.1.0] - Unreleased

An optional companion for the user's own computer: it retrieves recordings that a browser cannot
download by itself and hands them to the queue, where they are transcribed in the browser as before.
Files, direct links, and everything else work without it.

### Added

- **The companion** (`companion/`), a small Python app for Windows, macOS, and Linux that uses yt-dlp
  and FFmpeg. `start.cmd` and `start.sh` install it into its own folder, in exact versions with
  checksums, and start it. `check` shows what was found, `clean` deletes its temporary files, and
  `fetch` saves the sound of a link to a file, for browsers that cannot connect.
- Imports from pages on Internet Archive and Wikimedia Commons, from direct links whose website does
  not allow downloads from other sites (**Retry with companion**), and from files in formats browsers
  cannot read, such as AVI.
- **Connect companion**, under Import from URL: the browser asks for its permission, and the
  companion shows a code to type on the page. The page says whether the companion is connected, not
  running, blocked by the browser, too old, or too new, and how to set it up. It looks for the
  companion on its own only where the browser already allows it.
- Only the sound is handed over. It stays as it is where browsers can decode it, is copied out of
  videos without encoding it again, and is converted to FLAC, which loses nothing, otherwise.
- New statuses with real progress: Waiting for companion, Retrieving details, Retrieving audio,
  Preparing audio, and Transferring audio. Interrupted retrievals continue where they stopped, and
  items that wait for a connection continue once there is one.
- The title of the recording becomes the transcript's heading and file name. Markdown, plain text,
  and JSON exports also name the website and the creator, and JSON how the sound was prepared.
  **Source link** in the export options leaves all of this out.
- The companion's port can be changed, for when the usual one is taken: with `--port`, and on the page
  under Set up the companion.

### Security

- The companion listens on `127.0.0.1` only, answers one website, and that only after the user typed
  its code. Requests are checked for their host, origin, and session, and limited in size and number.
- It opens `https:` links of its listed sources only. The address of every connection is checked when
  it is made, so neither redirects nor changing DNS answers lead to private networks.
- It uses no cookies or accounts, starts other programs without a shell, limits their memory, and
  refuses to run as administrator or root. To websites it gives its name, version, and this project's
  address, and nothing about the user.
- [docs/companion.md](docs/companion.md#security) describes the threats considered, the test for each,
  and what remains.

### Changed

- The privacy explanation covers the companion.

## [2.0.0] - Unreleased

Import video and audio from links: paste a direct link to a media file, and it is downloaded
straight from the website that hosts it, transcribed on the device, and exported like any other
file.

### Added

- **Import from URL**, next to Upload files: a link field with Paste from clipboard, Import, and
  Import and transcribe, a short explanation of which links work, and validation with specific
  messages before anything is requested.
- **Import several links**, one per line: each line is checked on its own, repeated links are
  skipped, lines that cannot be imported stay in the box with their line number and reason, and
  the others join the queue in order. Several links pasted into the single field go to the list.
- Media is identified by its contents, not its extension or reported type: MP4, MOV, M4V, MKV,
  and WebM video, and MP3, WAV, M4A, AAC, FLAC, OGG, and Opus audio. Web pages, error pages, and
  formats the browser cannot decode (such as AVI) are explained instead of being imported.
- Links to pages on YouTube (including Shorts), X/Twitter, Instagram, TikTok, Facebook, Reddit,
  Vimeo, Twitch, and SoundCloud are recognized and explained; they are not imported.
- Downloads are streamed into the browser's private file system (origin private file system) as
  they arrive, with memory use independent of the file's size; browsers without it keep imports
  in memory, up to 1 GB, and the queue says so.
- Progress in real bytes for each download and for a batch, or an indeterminate state when the
  size is unknown. New statuses: Waiting to import, Connecting, Downloading, Validating media,
  and Waiting to transcribe.
- Imports join the existing transcription queue: they download while other files are
  transcribed (1 to 4 at a time, set in Settings), Import and transcribe starts the queue, and a
  failed import never holds up other files.
- Cancel, retry, and resume for each import and for all imports at once. A download that broke off
  continues with a range request where the website supports it, and only when it is verifiably
  the same file; otherwise it starts over.
- Replace link, for a link that expired, without removing the file from the queue.
- Explanations for invalid links, unsupported pages, blocked downloads (without claiming to know
  why the browser blocked one), sign-in required, access denied, not found, expired links,
  unsupported formats, full storage, interrupted and truncated downloads, and media that is no
  longer stored.
- With history on, imports are kept across reloads: downloads that stopped can be resumed,
  finished downloads are attached again from storage, and stored media nothing needs is cleaned
  up.
- Exports record where a transcript came from: the Markdown header's Source line, plain text, and
  JSON (link, host, final address after redirects, type, size, and import time). Source link in
  the export options leaves the link out.
- Settings: downloads at a time, and Allow links to this device and the local network (off by
  default).

### Security

- On the published site, links must use `https:` (plain `http:` only to this device). Script, data,
  file, and blob links, and links with a user name or password, are refused.
- Links to this device and the local network are refused by default, before anything is
  requested; a download that a website redirects to such an address is refused when it arrives.
- Downloads omit cookies and saved sign-ins and send no referrer.
- Access tokens and signatures (such as `X-Amz-Signature`, `token`, or `Expires`) are removed from
  every link that is shown, stored, logged, or exported, and links that carry them are never
  stored.

### Changed

- The privacy explanation describes what an import sends to the website it comes from, and what
  is stored on the device while it is in the queue.
- Long links in the queue are cut short on screen and shown in full when focused or tapped.

## [1.1.0] - Unreleased

Queue reliability: every queued file is transcribed in turn after a single click.

### Fixed

- Files added while another file was being transcribed, or still being inspected when Transcribe
  was selected, were never started: the queue stopped after the current file and waited for
  Transcribe to be selected again. The queue now keeps running until every waiting file is done,
  including files added or inspected later.
- A finished transcript is saved before the next file starts, so reloading right after a file
  finished no longer brings it back as interrupted.
- Pausing a file no longer starts the next one: pausing pauses the whole queue.
- Waiting files can be removed from the queue.
- A job that stopped for an unexpected reason is reported as failed instead of staying
  "Transcribing" forever.
- Storage failures are shown on the page and on the file whose transcript was not saved, instead
  of only in Settings.
- The upload area no longer reads "Drop more files here, or" with the button on the other side; it
  says "Drag and drop more video or audio files here."

### Added

- A queue summary: files completed, remaining, and failed, the total length of the recordings,
  overall progress weighted by recording length, the time left, the elapsed time, and what a
  finished run did.
- Per-file progress: status with an icon (a green checkmark once completed), progress bar,
  percentage, recording time processed out of the total, time left, and actions to download the
  Markdown transcript, view it, retry, or select the original file again.
- Queue controls: pause, resume, stop after the current file, cancel the queue, remove completed
  files, and download every completed transcript as a ZIP of Markdown files. Destructive actions
  ask first.
- The queue is restored after a reload, in order: finished transcripts, the interrupted file
  (continuing from its checkpoint), and waiting files. Adding the original files again gives
  restored files their media back after verifying them.
- Each file keeps the options it started with, so continuing it later uses the same model and
  language.
- Clicking anywhere in the upload area opens the file picker, and it highlights while files are
  dragged over it.

### Changed

- Statuses are named Waiting, Preparing, Loading model, Transcribing, Finalizing, Paused,
  Completed, Incomplete, Failed, Cancelled, and Interrupted throughout.
- Only the queue rows and panels whose file changed re-render, and exports are no longer rebuilt
  while the text of the part being transcribed changes.

## [1.0.0] - Unreleased

The first release: a private video and audio transcription website that runs entirely in the
browser.

### Added

- Transcription of video and audio files with OpenAI's Whisper models running on the device:
  Tiny, Base, Small, Medium, and Large v3 Turbo, with a recommendation for the current device.
  WebGPU acceleration with an automatic fallback to the CPU, including when the GPU runs out of
  memory or is lost during a job.
- Support for MP4, MOV, M4V, MKV, WebM, M4A, AAC, MP3, OGG, FLAC, and WAV, choosing among several
  audio tracks, and clear explanations for files that cannot be read (unsupported containers,
  encrypted audio, no audio, damaged or truncated files).
- Recordings of any length: audio is decoded and processed incrementally with a fixed amount of
  memory, silence is skipped, and transcript times match the recording.
- Automatic language detection or a chosen language, translation to English, a vocabulary prompt,
  optional word timestamps, and per-window language detection for multilingual recordings.
- A queue of several files with pause, resume, cancel, continue, retry of failed parts, and
  start over, with progress based on measured work.
- Crash recovery: progress is saved as it is made, and an interrupted job continues from its last
  checkpoint after the original file is selected again and verified.
- A transcript editor that fills in while transcription runs: search, find and replace, undo and
  redo, word and character counts, timestamps that play the media from that point, and the
  original text of edited segments.
- Exports to Markdown (Clean, Timestamped, and Minimal layouts), plain text, SubRip, WebVTT, and
  JSON, named after the source file; partial transcripts are labelled; several transcripts can be
  downloaded as one ZIP file; and a safe preview with copy to clipboard.
- Model downloads with progress, a model manager to remove downloaded models, and offline use
  once a model is downloaded.
- Light, dark, and system themes, keyboard and screen reader support, and a layout that works on
  phones.
- Deployment to GitHub Pages and continuous integration with unit, integration, real-model, and
  end-to-end browser tests.
