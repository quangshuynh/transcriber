# Architecture

Transcriber is a static website. Everything happens in the visitor's browser: reading the file,
decoding its audio, running the speech recognition model, editing, and exporting. There is no
server component, no account, and no analytics. After the page loads, the only network requests
are model downloads from the Hugging Face Hub (made once per model and then served from the
browser's cache) and, when the user imports from a link, the download of that file straight from
the website it points to.

One part is not in the browser, and optional: [the companion](companion.md), a program that users can
run on their own computer to retrieve recordings a web page may not download. Nothing on this page
depends on it.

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

- **Page (main thread).** React 19 interface with a Zustand store. The queue scheduler runs one
  job at a time (see [The queue](#the-queue)); a window runner walks through the recording in
  30-second windows, asks the media worker for audio, sends it to the inference worker, and
  assembles the transcript.
- **Media worker.** Inspects files and extracts audio. Each job gets its own worker, which is
  terminated when the job ends or is cancelled, so a stuck decoder can never hold up the page.
- **Import worker.** Downloads media from links into the browser's private file system (see
  [Importing from links](#importing-from-links)), and speaks to the companion if there is one. It
  starts with the first import, or when the user connects the companion.
- **Inference worker.** Loads the model once and keeps it between jobs. It falls back from the GPU
  to the CPU when WebGPU is missing, the GPU runs out of memory, or the device is lost. It handles
  one request at a time: a cancelled window can still be finishing, so the next one waits for it.

Workers communicate through a small request/response protocol (`src/lib/workers`) with request
ids, cancellation, timeouts, and transferable buffers, so audio is moved rather than copied.

## The queue

`src/services/transcription-controller.ts`, `src/lib/jobs/state-machine.ts`, `src/state`

Every file that is added waits in the queue. Two state machines describe everything that can
happen, and every change of status goes through them:

```text
 Job    waiting ─► preparing ─► (loading model) ─► transcribing ─► finalizing ─► completed
                                                        │                    └─► incomplete
                                                        ├─► pausing ─► paused ─► (picked again)
                                                        └─► failed · cancelled · interrupted
 Queue  idle ─► running ─► idle (nothing left)
                   ├─► paused ─► running
                   └─► stopping (after the current file) ─► idle
```

- **Completion is only reachable through finalizing**: a file is reported complete (and shown at
  100%) only after its transcript and final status have been stored, and the next file starts
  only after that. A file that fails while finalizing is marked failed, keeps its text, and the
  queue moves on.
- **Events that do not apply are ignored**, so a second completion or a result that arrives after
  Cancel cannot change a job.
- **Interrupted** marks the file that was being transcribed when the page closed; it continues
  from its checkpoint.

While the queue runs, the scheduler starts the next file whenever none is active: a paused or
interrupted file first, then waiting files in list order. It skips files that are still being
inspected, cannot be read, or need their original file again after a reload, so they never hold
up the others. Files added or inspected while the queue runs join it, and the queue keeps running
while a file is still being inspected instead of finishing without it.

**One file at a time.** The queue has a single active slot. It is taken synchronously, before
anything is awaited, and released only by the run that holds it, so repeated start requests or
late signals can never start a second job. Every update a run makes (a finished window, a gap,
progress text) is checked against the slot. Cancel detaches the run from the slot at once: the
model is interrupted, the file's audio worker terminated, and the next file starts, while anything
the detached run reports later is ignored. Messages from a worker are matched to their request
ids as well, so a duplicate or late reply cannot reach another request.

**Each file keeps its options.** The model, language, task, and prompt are captured when a file
first starts, so continuing it after a pause, a failure, or a reload uses the same ones. The model
stays loaded between files that use the same model and device.

**Controls.** Pausing the queue stops the current file at the next window boundary and starts
nothing else; resuming continues that file first. Stop after current file lets it finish and
leaves the rest waiting. Cancel queue cancels the current file (its text is kept) and every
waiting file. Cancelling one file moves on to the next. A failed or cancelled file can be retried
on its own, an incomplete one by retrying only its failed parts.

**Progress.** Overall progress weighs each file by its length, so an hour-long recording counts
sixty times a one-minute one. The time left is estimated from the speed measured in the current
run, once enough has been measured.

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

## Importing from links

`src/lib/import`, `src/services/import-manager.ts`, `src/services/import-backend.ts`,
`src/workers/import.worker.ts`

A link to a video or audio file can be imported instead of choosing a file. The file is
downloaded by the browser straight from the website that hosts it, stored on the device, and then
transcribed like any other file. Nothing goes through a server of Transcriber's (there is none)
or a proxy.

```text
 Page                                       Import worker
 ────────────────────────────────────       ──────────────────────────────────────────
 Link field, batch box                      fetch: CORS, no cookies, no referrer
   └ checked before any request              └ status, redirects, and type checked
 Import manager (1–4 downloads at a time)    └ first bytes identify the format
   └ queue item, media not yet arrived ◄──     └ each chunk written to the private file
        progress in real byte counts               system before the next is read
 Transcription queue ◄── stored file ──────  (or kept in memory, up to 1 GB)
```

- **Checked before anything is requested.** Links must use `https:`, except `http:` links to this
  device (loopback), which browsers treat as secure, and any `http:` link while the page itself is
  served over `http:` (as during development). Scripts, data, file, and blob links, links with a
  user name or password, and malformed addresses are refused with an explanation. Links to this
  device or the local network (`localhost`, loopback, private, link-local, and unique-local
  addresses, `.local` names) are blocked unless the user allows them in Settings, so a pasted link
  cannot point the browser at a router or printer. Where a redirect led is checked when the response
  arrives (only `http:` or `https:`, never from `https:` down to `http:`, and no local addresses
  unless allowed); the browser follows redirects itself, so it has sent that request by then, and
  the response is refused.
- **Video pages are recognized, not scraped.** Links to pages on YouTube (including Shorts),
  X/Twitter, Instagram, TikTok, Facebook, Reddit, Vimeo, Twitch, and SoundCloud are explained as
  pages rather than media files, and nothing is requested from those sites. Anything else is
  treated as a possible direct link: the file extension is only a hint.
- **Providers.** A link is handed to the first provider that handles its classification, listed in
  `src/lib/import/providers.ts`. `direct` downloads the file itself, as described here. `companion`
  has [the companion](companion.md#from-a-link-to-a-transcript) retrieve it: pages on Internet Archive
  and Wikimedia Commons, and, when the user asks for it, direct links the browser could not download.
  Whichever provider fetched it, the queue only ever receives the retrieved file, through the same
  storage, checks, limits, and controls.
- **One request per attempt.** The download is a single `GET` with `credentials: 'omit'`,
  `referrerPolicy: 'no-referrer'`, and `cache: 'no-store'`; there is no `HEAD` request, so hosts
  that reject `HEAD` work. HTTP statuses are explained (sign-in required, access denied, not
  found, expired, rate-limited, unavailable), and a signed link answered with 403 is reported as
  expired. When the browser blocks a response, the page cannot know why, so the message lists the
  likely causes (cross-origin restrictions, sign-in, an unavailable host) without claiming one.
- **Identified by content.** The server's `Content-Type` is not trusted: the first bytes decide.
  MP4, MOV, M4A, M4V, WebM, MKV, MP3, WAV, FLAC, Ogg, Opus, and AAC are recognized by their
  signatures; web pages, error documents, images, and formats the browser cannot decode (such as
  AVI) are explained instead of being stored. After the download the file goes through the same
  inspection as a local file, which checks that its audio can actually be decoded.
- **Bounded memory.** The response is read chunk by chunk, and each chunk is written to the
  origin private file system through a synchronous access handle in the worker before the next
  one is read, so memory use does not depend on the file's size. Browsers without that storage
  keep the download in memory instead, limited to 1 GB, and the queue says so. `Content-Length`
  is a hint: a download is complete when the stream ends, and one that ends before the announced
  size is reported as cut short, never as finished.
- **Resuming.** A download that stops keeps what it stored. Retrying asks for the rest with
  `Range: bytes=N-`, starting 64 KiB before the end of the stored part in case the last write was
  torn. The answer is accepted only if it starts where asked (shown by `Content-Range`, or by a
  length that adds up to the size seen before) and the file is recognizably the same: the same
  total size or the same `Last-Modified`, and neither differing. Otherwise, including when the
  host hides those headers from the page, the download starts over. A stored part of 64 KiB or
  less is downloaded again from the start.
- **In the queue.** A link becomes an ordinary queue item whose file arrives later, with its own
  statuses: Waiting to import, Connecting, Downloading, Validating media, then Waiting to
  transcribe. The transcription queue skips items whose media has not arrived, so downloads run
  alongside transcription and a failed import never holds up other files. The same link is not added
  twice. Cancelling or removing an item stops its download and deletes what was stored. Stored media
  of a finished transcript is kept for playback while editing, until a download needs the space or
  the page is next opened; media kept in memory is released as soon as its transcript is finished.
- **Links with access tokens.** Query parameters that look like signatures, tokens, keys, or
  expiry times (for example `X-Amz-Signature`, `sig`, `token`, `Expires`) are removed from every
  link that is shown, stored, or exported. The full link is kept only in memory while it is needed
  to download.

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

With history enabled (the default), the queue and its progress are saved in IndexedDB:

| Store       | Contents                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `jobs`      | File identity, media details, settings, status, checkpoint (position, context), place in the queue, and for imports, their source |
| `segments`  | Transcript segments, keyed by job, start time, and id                                                                             |
| `documents` | The user's edits                                                                                                                  |
| `imports`   | Links in the queue whose media has not arrived yet (waiting, downloading, or failed)                                              |

- Every inspected file in the queue is stored with its place in the queue as soon as it is added;
  a file taken out of the queue leaves it (a file that never started is forgotten, and a
  transcript stays in History).
- Each finished window's segments and the new checkpoint are written in one transaction, so a
  crash can never leave segments without a checkpoint or the reverse.
- A finished file's final status is stored before the queue starts the next file.
- Writes that change a stored job read and write it in one transaction, so saving the queue's
  order and a job's own progress never undo each other.
- Local media files are never stored. Media imported from a link is kept in the origin private
  file system while it is in the queue (see below).
- A link with access parameters is never stored: only its shortened form is.

When the page is opened again, the queue is restored in order: completed and incomplete files with
their transcripts, the file that was being transcribed as interrupted, and the files that were
waiting. Statuses map back exactly, so a completed file is never restored as one still to do.
Unfinished jobs stored by version 1.0, which had no queue positions, are still recovered.

A job belongs to the tab that has it in its list: that tab holds a Web Lock for the job until the
job leaves the list or the tab closes. Other tabs do not recover, open, run, or delete it, so two
tabs never write the same transcript, and a tab only changes the stored queue entries it put
there. Recovery waits briefly for a page that is reloading to let go of its jobs.

Restored files have no media until the original is selected again: adding the files again (by
dropping or choosing them) gives each restored job its file back, or a file is selected for one
job, or reopened from a remembered file handle if the user allowed that and the browser still
grants access. A file is matched by name, size, and modification time and verified by size and a
SHA-256 fingerprint of its first and last mebibyte before work resumes at the checkpoint. Files
are never read without the user choosing them.

Links are restored too. Nothing downloads on its own after a reload: a download that was under
way comes back as interrupted and continues from the bytes actually stored when it is resumed.
Media whose download had finished is attached again from the private file system, if it is still
there and the same size, and inspected again before use; media that is gone (cleared by the
browser, or kept only in memory) is explained and can be imported again. A link that had access
parameters must be pasted again. Once the queue is restored, stored media nothing needs any more
is deleted: that of finished transcripts and of items in no tab's queue, while media of a queue
open in another tab is left alone.

If storage fails (it is full, or the browser does not allow IndexedDB), the job is marked as not
saved and the page says so, so a transcript that exists only in the page is never lost unnoticed;
the queue keeps going.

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

| Layer                 | Location                       | What it covers                                                                                                  |
| --------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Unit                  | `src/**/*.test.ts(x)`          | Pure logic, components, storage, controller                                                                     |
| Queue                 | `src/services/*.test.ts`       | Scheduling, pause, stop, cancel, retry, reload recovery, duplicate and late worker messages (simulated model)   |
| Integration           | `tests/integration`            | Real decoding, the runner, the whole job pipeline                                                               |
| Smoke tests           | `tests/smoke`                  | Real Whisper inference in Node, including a queue of three recordings                                           |
| End-to-end            | `tests/e2e`, `tests/browser`   | Production build in Chromium with the real model and workers, including queues                                  |
| URL imports           | `tests/e2e/url-import.spec.ts` | Imports from a local media server that misbehaves on request, with the real model; an hour-long import's memory |
| Companion             | `companion/tests`              | The companion by itself: real processes, yt-dlp, and FFmpeg against a local web server; every threat considered |
| Website and companion | `tests/e2e/companion.spec.ts`  | On request (`E2E_COMPANION=1`) and in CI: the site at its production address, a real companion, the real model  |
| Long recordings       | `tests/e2e/queue-long.spec.ts` | On request (`E2E_LONG_MEDIA`): a queue of long recordings with the real model                                   |
| GPU                   | `playwright.config.ts`         | On request (`E2E_GPU=1`): the queue tests on the GPU in the installed Chrome                                    |
| Benchmark             | `bench`                        | Multi-hour recordings: memory, speed, completeness                                                              |

The queue tests that simulate the model (to make duplicate or late messages, failures, and reloads
happen on cue) are separate from the end-to-end tests, which run the real model and are never
mocked. Import tests use scripted servers in unit tests (`tests/helpers/fake-fetch.ts`, with an
in-memory private file system in `tests/helpers/opfs.ts`) and a real local HTTP server in the
browser tests (`tests/e2e/support/media-server.mjs`); neither reaches the internet. See
[benchmarks.md](benchmarks.md) for measured results.
