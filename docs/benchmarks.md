# Benchmarks

All numbers on this page were measured on one machine, on 30 November 2026, with the scripts in
[`bench/`](../bench), except those in [Importing from links](#importing-from-links) and
[Importing through the companion](#importing-through-the-companion), which name their own machine.
They describe this machine and this material; speed varies with the hardware, the browser, and the
recording.

| Machine |                                                                            |
| ------- | -------------------------------------------------------------------------- |
| CPU     | AMD Ryzen 7 7700X (8 cores, 16 threads)                                    |
| GPU     | NVIDIA GeForce RTX 4080, 16 GB (driver 621.40), WebGPU with 16-bit shaders |
| Memory  | 32 GB                                                                      |
| System  | Windows 11 (build 26300)                                                   |
| Browser | Chrome 158, production build served locally under `/transcriber/`          |
| Node.js | 24.18.0 (pipeline benchmark)                                               |

CPU inference uses one WebAssembly thread, as it does on GitHub Pages, which cannot enable
cross-origin isolation.

## Test material

- **Pipeline benchmark:** a 4-hour, 48 kHz stereo WAV file (2.76 GB) made by
  `scripts/make-long-fixture.mjs`: an 11-second public-domain speech clip followed by 4 seconds of
  silence, repeated. Every 15-second cycle must produce exactly one sentence at its start time.
- **Real-model runs:** one hour of continuous speech synthesized offline with Windows' built-in
  text-to-speech from seeded, never-repeating sentences (`bench/make-speech-recording.mjs`),
  encoded as MP4 with 64 kbit/s AAC audio, and a 10-minute excerpt (its first ten minutes).
  Because the script is known, `bench/compare-transcript.py` measures the word error rate and
  whether any speech was skipped.

## Long recordings without the model

`npm run bench:long` runs everything except the model on the 4-hour file: reading, decoding,
downmixing, resampling to 16 kHz, silence analysis, windowing, and transcript assembly. A detector
stands in for the model and reports each sentence it hears.

| 4-hour recording (2.76 GB)        | Result                                     |
| --------------------------------- | ------------------------------------------ |
| Time                              | 37 s (389 times faster than real time)     |
| Windows                           | 480                                        |
| Sentences found                   | 960 of 960, each within 0.1 s of its start |
| Audio buffer (peak)               | 9.2 MB                                     |
| JavaScript heap at each hour mark | 16, 15, 27, 16, 17 MB                      |
| JavaScript heap (peak)            | 36.5 MB                                    |
| Process memory (peak resident)    | 259 MB                                     |

Memory does not grow with the length of the recording: the audio buffer is fixed and decoded
audio is released as soon as it has been processed.

## Real transcription in the browser

Processing time is the time the app spent transcribing (its Elapsed statistic), excluding the
model download. The word error rate compares the transcript with the spoken script; the longest
missing run is the longest stretch of consecutive script words absent from the transcript, which
would reveal skipped speech.

| Recording | Model         | Device            | Processing time       | Speed    | Word error rate | Longest missing run |
| --------- | ------------- | ----------------- | --------------------- | -------- | --------------- | ------------------- |
| 60 min    | Whisper Small | GPU (WebGPU)      | 12 min 11 s           | 4.9×     | 1.03%           | 3 words             |
| 10 min    | Whisper Base  | GPU (WebGPU)      | 1 min 20 s            | 7.5×     | 1.05%           | 2 words             |
| 10 min    | Whisper Base  | CPU (WebAssembly) | 1 min 20 s–1 min 35 s | 6.3–7.5× | 0.85%           | 1 word              |

Whisper Small is the model the app recommends for this GPU. On the hour-long run, the word error
rate was 1.03%, no more than 3 consecutive words of the script were missing anywhere, no gap
between consecutive segments was longer than a pause between two sentences (0.63 s), every segment
was in order without overlaps, and the last segment ended at 60:00. The audio buffer stayed at
9.6 MB, and the page's JavaScript heap stayed between 13 and 37 MB for the whole hour (the model
itself lives in the inference worker and GPU memory). Whisper Small (325 MB) downloaded and was
ready in 15 seconds on a fast connection; later runs load it from the browser cache.

For Whisper Base, the GPU was barely faster than the CPU on this machine. Larger models were not
measured on the CPU.

### Ending windows at pauses

Whisper reads 30-second windows. When a window ended in the middle of a sentence, Whisper Base
often closed its last segment at the window's edge without the cut words, with nothing in the
timestamps to show it. Windows now end at the latest pause in their last ten seconds. On the same
10-minute recording with Whisper Base:

| Windows          | Device | Word error rate | Longest missing run |
| ---------------- | ------ | --------------- | ------------------- |
| Fixed 30 seconds | CPU    | 7.26%           | 21 words            |
| Ending at pauses | CPU    | 0.85%           | 1 word              |
| Fixed 30 seconds | GPU    | 8.64%           | 44 words            |
| Ending at pauses | GPU    | 1.05%           | 2 words             |

Run back to back on the CPU, both versions took the same time (fixed: 1 min 29 s and 1 min 25 s;
ending at pauses: 1 min 35 s and 1 min 20 s). With fixed windows, Whisper Small transcribed the
hour-long recording at 4.9× with a 1.06% word error rate and at most 3 consecutive words missing.

### Repeated speech is slower

Whisper's reference algorithm decodes a window again at higher temperatures when its text is
unusually repetitive (zlib compression ratio above 2.4), which catches hallucination loops. A
speaker who genuinely repeats themselves triggers it too. With the speech clip repeated every
15 seconds (two identical sentences per window), every window failed the check at all four
temperatures and Whisper Small ran at 2.1× instead of 4.9×. Timing one 30-second window directly:

| Window                  | Decoding attempts | Time    |
| ----------------------- | ----------------- | ------- |
| One sentence            | 1                 | 1.8 s   |
| Two identical sentences | 4                 | 13–14 s |

When every attempt fails, the app keeps the most confident one, which for genuinely repeated
speech is the first.

### Decoding overhead

On the same 30-second window, Whisper Small on WebGPU took 1.80 s through the app's engine (which
adds timestamp handling, confidence tracking, and the no-speech check) and 1.65 s with
Transformers.js's plain `generate()`.

## A queue of long recordings

`tests/e2e/queue-long.spec.ts` adds several long MP4 files (H.264 video with AAC audio) at once,
selects Transcribe once, and waits until every file is completed, with the real model and workers
in the production build. It checks that only one file is transcribed at a time and records how
long each file took and how soon the next one started after the previous one was finalized.

Six files, 155 minutes of recordings, Whisper Tiny on the CPU (WebAssembly):

| File                               | Length     | Processing time | Next file started after |
| ---------------------------------- | ---------- | --------------- | ----------------------- |
| `tts-60m.mp4` (varied speech)      | 60 min     | 6 min 43 s      | 2 ms                    |
| `tts-20m.mp4`                      | 20 min     | 2 min 06 s      | 1 ms                    |
| `tts-10m.mp4`                      | 10 min     | 1 min 14 s      | 2 ms                    |
| `speech-60m.mp4` (repeated speech) | 60 min     | 5 min 55 s      | 1 ms                    |
| `tts-2m.mp4`                       | 2 min      | 12 s            | 2 ms                    |
| `speech-3m.mp4`                    | 3 min      | 37 s            | —                       |
| **All six, after a single click**  | 2 h 35 min | **16 min 48 s** |                         |

Three files, 32 minutes of recordings, Whisper Tiny on the GPU (WebGPU, `E2E_GPU=1`):

| File                                | Length | Processing time | Next file started after |
| ----------------------------------- | ------ | --------------- | ----------------------- |
| `tts-20m.mp4`                       | 20 min | 1 min 50 s      | 2 ms                    |
| `tts-10m.mp4`                       | 10 min | 52 s            | 1 ms                    |
| `tts-2m.mp4`                        | 2 min  | 10 s            | —                       |
| **All three, after a single click** | 32 min | **2 min 51 s**  |                         |

The gap between files is the time from the previous file being finalized (its transcript stored)
to the next one starting.

## Importing from links

Measured on 13 December 2026 on a different machine from the rest of this page: an AMD Ryzen 9
9950X with 32 GB of memory, Windows 11 (build 26300), in headless Chromium 159 (Playwright 1.65.1)
with the production build served locally under `/transcriber/`.

The browser test "imports an hour-long recording to storage without holding it in memory"
(`tests/e2e/url-import.spec.ts`) imports a generated WAV recording (a quiet tone, 16 kHz mono,
16-bit) from the local media server, which sends it at about 40 MB/s so that memory can be sampled
while it downloads. About eight times a second it reads, through the Chrome DevTools Protocol, the
memory that the page and the import worker retain after a garbage collection: the JavaScript heap,
the embedder heap, and array buffer contents. The browser's own network and file buffers are not
included. The test checks that the whole file ended up in the private file system, and fails if
either peak reaches a tenth of the file's size.

| Recording | File size | Import time | Page, peak (growth)     | Import worker, peak | Samples |
| --------- | --------- | ----------- | ----------------------- | ------------------- | ------- |
| 1 hour    | 115.2 MB  | 3.0 s       | 7.7–7.9 MB (1.6–1.8 MB) | 0.5–1.3 MB          | 25      |
| 4 hours   | 460.8 MB  | 11.7 s      | 7.9 MB (1.8 MB)         | 1.3 MB              | 95      |

The one-hour row covers five runs, the four-hour row one (`E2E_IMPORT_SECONDS=14400`). Four times
as much data needed about the same memory: each chunk is written to the private file system before
the next one is read.

## Importing through the companion

Measured on 22 December 2026 on an AMD Ryzen 9 9950X3D with 32 GB of memory, Windows 11 (build
26300), Python 3.14.6, yt-dlp 2026.12.12, and FFmpeg 8.1.2.

`bench/companion-memory.py` generates three recordings that the
[companion](companion.md#from-a-link-to-a-transcript) treats differently, serves them from the same
computer, and imports them as the website does. Every 30 ms it reads how much private memory each of
the companion's processes uses.

| Recording                        | Retrieved → handed over | Ready after | Sent in | Service | yt-dlp  | ffprobe | FFmpeg   | Peak on disk |
| -------------------------------- | ----------------------- | ----------- | ------- | ------- | ------- | ------- | -------- | ------------ |
| 1 hour, WAV, passed on           | 115.2 → 115.2 MB        | 1.6 s       | 1.8 s   | 38.6 MB | 47.4 MB | 19.9 MB |          | 115.2 MB     |
| 3 hours, WAV, passed on          | 345.6 → 345.6 MB        | 1.8 s       | 2.9 s   | 39.0 MB | 48.4 MB | 19.3 MB |          | 345.6 MB     |
| 1 hour, MP4, its AAC copied out  | 44.2 → 44.1 MB          | 2.8 s       | 0.5 s   | 39.8 MB | 48.4 MB | 20.5 MB | 50.2 MB  | 85.1 MB      |
| 3 hours, MP4, its AAC copied out | 132.6 → 132.2 MB        | 6.4 s       | 2.2 s   | 41.4 MB | 48.6 MB | 69.8 MB | 121.9 MB | 264.8 MB     |
| 1 hour, AC-3, converted to FLAC  | 87.2 → 48.0 MB          | 6.1 s       | 0.6 s   | 42.2 MB | 47.4 MB | 19.4 MB | 33.1 MB  | 133.1 MB     |
| 3 hours, AC-3, converted to FLAC | 261.6 → 144.1 MB        | 9.9 s       | 1.5 s   | 43.0 MB | 48.2 MB | 20.7 MB | 33.0 MB  | 405.3 MB     |

- **The service and yt-dlp** need the same memory for any length: 36 MB when idle, and about 90 MB
  together during an import. No part of the companion holds a recording in memory.
- **FFmpeg** keeps an index of the sound in memory while it copies AAC into an M4A file, about 36 MB
  for each hour. ffprobe reads the index of an MP4 file as a whole. The other formats have none.
- **On disk**, an import needs the file that was retrieved and, while it is being prepared, the result
  beside it.

The browser test "hands over a recording of three hours without holding it in memory"
(`tests/e2e/companion.spec.ts`) looks at the other side, as described in
[Importing from links](#importing-from-links). In four runs, in headless Chromium 159 and Chrome 159, a
WAV recording of three hours (345.6 MB) went from the media server through the companion into the
private file system in 6.5 to 8.3 s. The page retained at most 8.7 to 10.0 MB, 0.3 to 1.6 MB more than
before the import, and the import worker 3.0 to 4.2 MB (45 to 55 samples).

## Timestamp accuracy across formats

`tests/browser/timing.spec.ts` decodes the same speech clip from every supported format with the
browser's own decoders and measures where the speech lands compared with the uncompressed WAV:

| Format                         | Offset       | Length difference |
| ------------------------------ | ------------ | ----------------- |
| FLAC, MP4, MOV, M4V, M4A (AAC) | 0 ms         | 0–6 ms            |
| MKV (AAC)                      | 0.25 ms      | 6.5 ms            |
| WebM, OGG (Opus)               | 0.06–0.56 ms | 13–13.5 ms        |
| MP3                            | 0 ms         | 24.8 ms           |
| Raw AAC (`.aac`, ADTS)         | 23 ms        | 29.5 ms           |

Raw AAC files cannot record the encoder's start-up delay (1,024 samples), so decoders keep it;
every other format records it and the delay is removed.

## Reproducing

```sh
# Pipeline benchmark (Node; writes bench-results/*.json)
node scripts/make-long-fixture.mjs --minutes 240 --format wav
npm run bench:long

# Real-model runs (Windows, for the speech synthesis): create the recording, transcribe it in
# the app with the model and device to test, download the JSON export, and compare it
node bench/make-speech-recording.mjs --minutes 60
python bench/compare-transcript.py .cache/long/tts-60m.txt tts-60m.json

# Timestamp accuracy across formats
npx playwright test --project=browser-modules

# Memory while importing from a link (Chromium; set E2E_IMPORT_SECONDS for a longer recording)
npx playwright test tests/e2e/url-import.spec.ts --project=desktop -g "hour-long"

# Memory while importing through the companion (needs FFmpeg; start the companion once before)
pip install psutil
python bench/companion-memory.py --minutes 180
E2E_COMPANION=1 npx playwright test tests/e2e/companion.spec.ts --project=companion -g "three hours"

# A queue of long recordings (add E2E_GPU=1 to also run it on the GPU)
node scripts/make-long-fixture.mjs --minutes 60
E2E_LONG_MEDIA=".cache/long/tts-60m.mp4;.cache/long/speech-60m.mp4" npx playwright test queue-long
```
