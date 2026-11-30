# Security

## Reporting a vulnerability

Please report security problems privately through GitHub's private vulnerability reporting: open
the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public
issue for a vulnerability. Include the steps to reproduce it, the browser and version, and, if a
file is needed to trigger it, a description of the file rather than a file with private content.

Reports are acknowledged as soon as possible, and fixes are released by deploying the website, so
only the currently deployed version is supported.

## Security model

Transcriber runs entirely in the browser. Its security rests on these properties:

- **No server and no uploads.** Media, audio, transcripts, and edits never leave the device. The
  page makes no requests other than downloading the static site and the speech recognition model
  files from the Hugging Face Hub. There is no telemetry, analytics, or third-party script, and the
  end-to-end tests fail if the page contacts any other host or sends data anywhere.
- **Pinned downloads.** Every model file is requested at a fixed Hugging Face commit, and the
  ONNX Runtime version is pinned exactly. The WebAssembly runtime is served from the site itself,
  not from a CDN.
- **Untrusted files stay contained.** Media files are parsed and decoded in a dedicated worker
  that is terminated when its job ends. Unsupported, encrypted, damaged, and disguised files are
  detected and explained rather than processed blindly.
- **Untrusted text is never markup.** File names and transcript text are rendered as text by
  React, never as HTML, with control and bidirectional-override characters removed, so a crafted
  file name cannot disguise itself. The Markdown preview is built from plain text nodes, and every
  export escapes the syntax of its format (Markdown, WebVTT, SubRip) so transcript text cannot
  inject formatting, cues, or HTML into the files.
- **Local data stays local and can be removed.** With history enabled, transcripts and progress
  are stored in the browser's IndexedDB for crash recovery; media files are never stored. Saved
  transcripts can be deleted individually or all at once in Settings, and history can be turned
  off. Access to selected files is only remembered when the user turns that option on, and the
  browser asks before the access is used again.

## Known limitations

- Model files are verified by HTTPS and the pinned commit, not by a checksum of their contents.
- Like any website, the integrity of the code depends on GitHub Pages and the repository.
