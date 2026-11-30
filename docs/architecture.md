# Architecture

Transcriber is a static website. Everything happens in the visitor's browser: reading the file,
decoding its audio, running the speech recognition model, editing, and exporting. There is no
server component, no account, and no analytics. The only network requests after the page loads are
model downloads from the Hugging Face Hub, made once per model and then served from the browser's
cache.

## Overview

```text
 Page (React)                         Media worker (one per job)        Inference worker
 ───────────────────────────────      ─────────────────────────────     ──────────────────────────
 Drop zone, queue, options            Mediabunny: demux + decode         Transformers.js + ONNX
 Transcription controller ◄─RPC──►    (WebCodecs) → mono → 16 kHz        Runtime Web (WebGPU or
   └ window runner                    → silence analysis                 WebAssembly)
 Transcript editor, exports           → ring buffer (150 s, 9.6 MB)      Whisper encoder + decoder
 IndexedDB (jobs, segments, edits)                     ▲                            ▲
                                                       │ 30-second windows          │
                                      Runner reads a window ──► engine transcribes ─┘
```

- **Page (main thread).** React 19 interface with a Zustand store. The transcription controller
  runs one job at a time from the queue; a window runner walks through the recording in 30-second
  windows, asks the media worker for audio, sends it to the inference worker, and assembles the
  transcript.
- **Media worker.** Inspects files and extracts audio. Each job gets its own worker, which is
  terminated when the job ends or is cancelled, so a stuck decoder can never hold up the page.
- **Inference worker.** Loads the model once and keeps it between jobs. It falls back from the GPU
  to the CPU when WebGPU is missing, the GPU runs out of memory, or the device is lost. It handles
  one request at a time: a cancelled window can still be finishing, so the next one waits for it.

Workers communicate through a small request/response protocol (`src/lib/workers`) with request
ids, cancellation, timeouts, and transferable buffers, so audio is moved rather than copied.

## Reading media

`src/lib/media` and `src/lib/audio`

1. **Inspection.** Files are identified by their contents, not their extension. Mediabunny reads
   the container (MP4, MOV, M4V, MKV, WebM, M4A, AAC, MP3, OGG, FLAC, WAV). Formats the browser
   cannot open (AVI, ASF/WMV, FLV, RealMedia, MPEG-PS, AMR) are recognized by their signature and
   explained instead of being reported as damaged. Encrypted (DRM) tracks, files without audio,
   undecodable codecs, and truncated files are detected before work starts. Files with several
   audio tracks let the user pick one.
2. **Decoding.** Audio is decoded incrementally with the browser's WebCodecs decoders through
   Mediabunny's packet reader; the file is never read into memory as a whole, so file size does
   not matter.
3. **Timeline alignment.** Decoded chunks are placed by their timestamps: gaps become silence,
   overlaps are trimmed, and jitter under 20 ms is ignored, so transcript times match the
   video's own timeline even for files with discontinuities.
4. **Conversion.** Channels are averaged to mono and resampled to 16 kHz with a polyphase
   windowed-sinc (Kaiser) filter.
5. **Buffering.** Samples go into a ring buffer that holds at most 150 seconds (9.6 MB). The
   decoder works up to 45 seconds ahead of the reader and pauses when the buffer is full
   (backpressure), so memory stays the same for a five-minute clip and a four-hour recording.
6. **Damaged data.** A packet that fails to decode is replaced by silence of the same length and
   reported; after 25 consecutive failures the rest of the file is recorded as a gap.

## Recognizing speech

`src/lib/jobs/runner.ts`, `src/engine/whisper-engine.ts`

Whisper processes 30-second windows. The runner implements the long-form algorithm of OpenAI's
reference implementation, with additional safeguards:

- **Silence.** Each window's loudness is measured in 20 ms frames (−50 dBFS threshold). Windows
  without sound are skipped without running the model, and leading silence longer than a second
  is skipped up to just before the first sound.
- **Windows end at pauses.** A full window ends at the latest pause in its last ten seconds
  (judged against the window's own noise floor), so the model never sees a sentence cut in half.
  Smaller models tend to drop the words of a sentence cut at the edge without any sign in the
  timestamps; ending windows at pauses removed those losses in our measurements (see
  [benchmarks.md](benchmarks.md)). Audio without clear pauses keeps 30-second windows.
- **Window boundaries.** Whisper marks the start and end of each segment. A segment still open at
  the end of the window is not used; the next window starts at the last complete timestamp, so
  words are never cut in half. Words heard twice at a boundary are removed, but only when the new
  window starts in the middle of sound: a speaker repeating themselves after a pause is kept.
- **Skipped speech.** If Whisper stops after the first sentence of a window and declares the rest
  silent, the runner checks the audio itself; when clear sound follows the last segment, the next
  window starts there instead of jumping ahead.
- **Quality checks.** Each window is decoded greedily first. If the text is unusually repetitive
  (zlib compression ratio above 2.4) or the model is unsure (average log-probability below −1),
  it is decoded again at temperatures 0.2, 0.4, and 0.6. If every attempt fails, the most
  confident one is kept. A window the model judges to have no speech (no-speech probability above
  0.6 with low confidence) produces no text, and text placed over silent audio, a common Whisper
  hallucination, is discarded. Repetition loops at the end of a window are trimmed.
- **Context.** The last 223 text tokens of the previous window are passed as a prompt to keep
  spelling and style consistent; an optional user prompt (names, terms) comes first.
- **Language.** Detected from the first window with speech (or set by the user), optionally per
  window for recordings that switch languages. Translation to English uses Whisper's translate
  task.
- **Failures.** A window that fails is retried up to three times; after that it is recorded as a
  gap and processing continues. Gaps can be retried later without redoing anything else; a gap
  being retried shrinks as its windows are transcribed, so pausing or cancelling the retry never
  loses the record of what is still missing, and a window that fails again becomes a gap of its
  own. A job with gaps is never reported as complete.
- **Word timestamps (optional).** Computed from cross-attention with dynamic time warping, using
  the timestamped ONNX exports of each model.

The engine decodes with Transformers.js and ONNX Runtime Web. WebGPU is used when available, with
16-bit encoder weights and a 4-bit decoder on GPUs that support 16-bit shaders; otherwise the
WebAssembly runtime runs 8-bit quantized models on the CPU. Every model file is requested at a
pinned Hugging Face commit, so downloads never change underneath the app.

## Transcript, edits, and exports

`src/lib/transcript`, `src/lib/editor`, `src/lib/export`

- **Segments** carry absolute start and end times, text, optional word timings, and the language.
  They are the canonical transcript.
- **Edits** are stored separately, keyed by segment id, with undo and redo. The model's original
  text is never overwritten, so the original can always be shown or exported, and segments
  arriving while the user edits never conflict with edits.
- **Gaps** describe parts of the recording without a transcript (failed, damaged, or truncated)
  and why.
- **Exports** are generated from one canonical document built from segments, edits, and gaps:
  Markdown (Clean, Timestamped, Minimal), plain text, SubRip, WebVTT, and JSON. Partial
  transcripts are labelled in the file name, a status line, and notes at each gap. Text is escaped
  for each format so it is always shown literally.

## Persistence and recovery

`src/lib/storage`, `src/services/persistence.ts`, `src/services/recovery.ts`

With history enabled (the default), progress is saved in IndexedDB as the job runs:

| Store       | Contents                                                               |
| ----------- | ---------------------------------------------------------------------- |
| `jobs`      | File identity, media details, settings, checkpoint (position, context) |
| `segments`  | Transcript segments, keyed by job, start time, and id                  |
| `documents` | The user's edits                                                       |

Each finished window's segments and the new checkpoint are written in one transaction, so a crash
can never leave segments without a checkpoint or the reverse. Media files are never stored.

When the page is opened again, jobs that were running are marked interrupted and offered for
recovery. A job belongs to the tab that has it in its list: that tab holds a Web Lock for the job
until the job leaves the list or the tab closes. Other tabs do not recover, open, run, or delete
it, so two tabs never write the same transcript. Recovery waits briefly for a page that is
reloading to let go of its jobs. Continuing requires the original file: it is selected again (or reopened from a
remembered file handle, if the user allowed that) and verified by size and a SHA-256 fingerprint
of its first and last mebibyte before work resumes at the checkpoint.

## Interface

`src/components`, `src/styles`

The visual design follows a dark, graphite style with a single cobalt accent reserved for the main
action and focus, pill-shaped controls, and flat cards; a light theme mirrors it, and the theme
follows the system setting unless chosen. The transcript editor renders only the rows on screen,
so transcripts with thousands of segments stay responsive. All controls work from the keyboard,
focus is kept in place when controls change or disappear, progress and results are announced to
screen readers, and the layout works from 320 px wide. Text from files (names, transcripts) is
rendered as text, never as HTML, with control and bidirectional-override characters removed.

## Testing

| Layer             | Location                     | What it covers                                     |
| ----------------- | ---------------------------- | -------------------------------------------------- |
| Unit              | `src/**/*.test.ts(x)`        | Pure logic, components, storage, controller        |
| Integration       | `tests/integration`          | Real decoding, the runner, the whole job pipeline  |
| Engine smoke test | `tests/smoke`                | Real Whisper inference in Node                     |
| End-to-end        | `tests/e2e`, `tests/browser` | Production build in Chromium with the real model   |
| Benchmark         | `bench`                      | Multi-hour recordings: memory, speed, completeness |

See [benchmarks.md](benchmarks.md) for measured results.
