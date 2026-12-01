# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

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
