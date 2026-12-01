# Transcriber

Turn video and audio into text, privately. Transcriber runs OpenAI's Whisper speech recognition
model inside your browser, so your recordings never leave your device.

**Use it at <https://quangshuynh.github.io/transcriber/>**

![Transcriber with a finished transcript, the editor, and Markdown export](docs/screenshots/transcript-dark.png)

## How it works

1. Drop video or audio files onto the page, or choose them.
2. Select **Transcribe**. Every file in the queue is transcribed in turn, including files you add
   while it runs. The first time, the speech recognition model is downloaded (from 44 MB
   to 1.5 GB depending on the model); after that it works offline.
3. Watch the transcript appear, correct it as you go, and download it as Markdown, plain text,
   subtitles, or JSON.

## Features

- **Private.** Files are read and transcribed on your device. Nothing is uploaded, and there are
  no accounts, analytics, or tracking.
- **Any length.** Recordings are processed piece by piece with a fixed amount of memory, so a
  four-hour lecture works like a five-minute clip. Silence is skipped and timestamps match the
  recording.
- **Common formats.** MP4, MOV, M4V, MKV, WebM, M4A, AAC, MP3, OGG, FLAC, and WAV. Files with
  several audio tracks let you pick one. Files that cannot be read (for example AVI, encrypted, or
  damaged files) are explained instead of failing silently.
- **Fast where possible.** Uses the GPU through WebGPU, and the CPU otherwise.
- **Accurate options.** Five model sizes, automatic language detection for 99 languages (plus
  Cantonese with Whisper Large v3 Turbo),
  translation to English, a vocabulary prompt for names and terms, and word-level timestamps.
- **A queue for hours of footage.** Add as many files as you like and start once: each is
  transcribed in turn, and the queue shows every file's progress, the overall progress weighted by
  recording length, and the time left. Pause or cancel the queue, stop it after the current file,
  cancel or retry single files, and download each transcript as soon as it is done.
- **Safe from crashes.** Progress is saved as it is made, and the queue is restored after a
  reload: finished transcripts stay finished, and the file that was interrupted continues where it
  left off once you select the original files again.
- **Editable.** Search, find and replace, undo and redo, jump to any moment in the recording, and
  compare with the original text.
- **Useful exports.** Markdown in three layouts (clean paragraphs, timestamped, or text only),
  plain text, SubRip and WebVTT subtitles, and JSON, named after your file. Download all
  finished transcripts at once as a ZIP file.
- **Accessible.** Keyboard and screen reader support, light and dark themes, and a layout that
  works on phones.

## Models

| Model                  | Download (GPU) | Download (CPU) | Good for                            |
| ---------------------- | -------------- | -------------- | ----------------------------------- |
| Whisper Tiny           | 65 MB          | 44 MB          | Quick drafts, slower devices        |
| Whisper Base           | 113 MB         | 80 MB          | Clear speech on most computers      |
| Whisper Small          | 325 MB         | 252 MB         | Accents and other languages         |
| Whisper Medium         | 955 MB         | 990 MB         | Difficult audio, with a capable GPU |
| Whisper Large v3 Turbo | 1.47 GB        | 1.09 GB        | Best accuracy, with a fast GPU      |

GPU sizes are for GPUs that support 16-bit shaders. The app recommends a model for your device
and shows how much storage downloaded models use; they can be removed in Settings.

## Performance

Measured on a desktop with an AMD Ryzen 7 7700X and an NVIDIA GeForce RTX 4080 in Chrome,
using an hour of continuous speech whose script is known:

- **One hour in 12 minutes** with Whisper Small on the GPU (4.9 times faster than real time),
  with a 1.0% word error rate and no skipped speech.
- **Ten minutes in about 1 minute 20 seconds** with Whisper Base, on the GPU or the CPU.
- **Memory stays flat.** Everything except the model processes a four-hour, 2.8 GB recording in
  37 seconds with a fixed 9.6 MB audio buffer.

See [docs/benchmarks.md](docs/benchmarks.md) for the method, all results, and how to reproduce
them.

## Browser support

Transcriber needs WebAssembly and the browser's built-in audio decoders (WebCodecs); WebGPU
makes it faster where available. Tested so far:

| Browser                           | How                                               | Result                                                                                                    |
| --------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Chrome 158 (Windows)              | By hand on the GPU and CPU, and the browser tests | Everything works                                                                                          |
| Chromium (headless, Playwright)   | Browser tests with the real model                 | All tests pass                                                                                            |
| Firefox 159 (Playwright)          | Browser tests with the real model                 | All tests pass; Firefox kept WebGPU off on this machine, so it ran on the CPU                             |
| WebKit 27.2 (Playwright, Windows) | Browser tests with the real model                 | The interface works and WAV files transcribe; this build cannot decode AAC or H.264 (MP4, M4A, MOV) audio |

Safari, Edge, and mobile browsers have not been tested yet. Playwright's WebKit for Windows lacks
codecs that Safari includes, so its results say little about Safari.

## Screenshots

| Adding files                                                              | Exporting                                                                   |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| ![Light theme with three files waiting](docs/screenshots/start-light.png) | ![Export options with a Markdown preview](docs/screenshots/export-dark.png) |

![A queue of recordings: one completed, one being transcribed, others waiting](docs/screenshots/queue-light.png)

![The interface on a phone](docs/screenshots/mobile-light.png)

## Limitations

- Accuracy depends on the model and the recording. Small models make more mistakes with names,
  accents, overlapping speakers, music, and noise, and Whisper can merge or occasionally drop
  sentences that repeat word for word.
- Speakers are not identified (no diarization).
- On the CPU, larger models can be slower than real time. GitHub Pages cannot enable the browser
  features needed for multi-threaded WebAssembly, so CPU inference uses one thread.
- Raw AAC files (`.aac`) cannot record the encoder's start-up delay, so their timestamps can be
  about 23 ms late. MP4, M4A, and the other containers are exact.
- Models are downloaded from the Hugging Face Hub, which must be reachable the first time.
- Browsers may delete stored models and saved transcripts when the device runs low on space.
- If the model stops responding without an error (for example, a GPU driver hang that the browser
  does not report as a lost device), later transcriptions wait for it. Reloading the page
  recovers, and saved progress is kept.

## Development

Requires Node.js 24.

```sh
npm ci
npm run dev        # http://localhost:5173/transcriber/
npm test           # unit and integration tests
npm run test:e2e   # browser tests with the real model (first run: npm run test:e2e:install)
npm run build      # production build in dist/
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for all checks and guidelines, and
[docs/architecture.md](docs/architecture.md) for how it works.

Pushing to `main` deploys the site to GitHub Pages through
[.github/workflows/deploy.yml](.github/workflows/deploy.yml).

## Privacy and security

See [SECURITY.md](SECURITY.md) for how Transcriber protects your data and how to report a
vulnerability.

## License

Transcriber is released under the [MIT License](LICENSE). It builds on open-source software and
OpenAI's Whisper models; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
