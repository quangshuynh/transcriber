# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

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
