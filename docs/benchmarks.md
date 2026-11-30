# Benchmarks

All numbers on this page were measured on one machine, on 30 November 2026, with the scripts in
[`bench/`](../bench). They describe this machine and this material; speed varies with the
hardware, the browser, and the recording.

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
```
