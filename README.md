# Transcriber

Turn video and audio into text, privately. Transcriber runs OpenAI's Whisper speech recognition
model inside your browser, so your recordings never leave your device.

**Use it at <https://quangshuynh.github.io/transcriber/>**

![Transcriber with a finished transcript, the editor, and Markdown export](docs/screenshots/transcript-dark.png)

## How it works

1. Drop video or audio files onto the page, choose them, or paste a link to a video or audio
   file under **Import from URL**.
2. Select **Transcribe**. Every file in the queue is transcribed in turn, including files you add
   while it runs. The first time, the speech recognition model is downloaded (from 44 MB
   to 1.5 GB depending on the model); after that it works offline.
3. Watch the transcript appear, correct it as you go, and download it as Markdown, plain text,
   subtitles, or JSON.

## Features

- **Private.** Files are read and transcribed on your device. Nothing is uploaded, and there are
  no accounts, analytics, or tracking. Links you import are downloaded straight from the website
  that hosts the file, without cookies, and never through another server.
- **Import from links.** Paste a direct link to a video or audio file, or many links at once, one
  per line. Each file is downloaded to your device with progress in real bytes, then transcribed
  like any other file. Downloads can be cancelled, retried, and resumed, and they run while other
  files are being transcribed. See [Importing from links](#importing-from-links).
- **An optional companion.** A small app for your own computer retrieves recordings that a browser
  cannot download by itself, such as those on Internet Archive and Wikimedia Commons pages. Nothing
  else needs it. See [The companion](#the-companion-optional).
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

## Importing from links

Choose **Import from URL**, paste a link, and select **Import and transcribe** (or **Import** to
transcribe later). **Import several links** takes one link per line: each line is checked on its
own, repeated links are skipped, and lines that cannot be imported stay in the box with the reason,
while the others are added to the queue in order.

**Which links work.** Links that lead straight to a media file, such as
`https://example.com/video.mp4`, including signed links from cloud storage and links that
redirect to the file. The file's contents decide what it is, not its extension or the type the
server reports: MP4, MOV, M4V, MKV, and WebM videos, and MP3, WAV, M4A, AAC, FLAC, OGG, and Opus
audio. The browser still has to be able to decode the audio, which is checked before
transcription starts.

**Which links do not.** Pages on YouTube (including Shorts), X/Twitter, Instagram, TikTok,
Facebook, Reddit, Vimeo, Twitch, and SoundCloud are recognized and explained, but not imported.
Links that need you to be signed in do not work either, because no cookies or saved sign-ins are
sent. If you are allowed to download such a recording, download it yourself and add it with
**Upload files**. Pages on Internet Archive and Wikimedia Commons work with
[the companion](#the-companion-optional).

**The website must allow it.** A browser only lets a page read a file from another website when
that website allows it (with CORS headers). Many file hosts and storage services do; when one does
not, the browser blocks the download, and the page cannot tell exactly why, so Transcriber lists
the likely causes. Nothing is routed through a proxy to get around this. If you use the companion,
it can retrieve such a file on your own computer instead.

**What happens to the file.** It is written to this site's private storage in your browser as it
arrives, so memory use stays the same for any file size; browsers without that storage keep it in
memory instead, limited to 1 GB, and the queue says so. It is deleted when you remove it from the
queue or cancel the import, and once its transcript is finished it is deleted the next time the
page opens. After a reload, a download that stopped can continue where it left off if the website
supports resuming, and finished downloads are picked up again from storage.

**Links with access tokens.** Parameters such as `X-Amz-Signature`, `token`, or `Expires` are
removed from links wherever they are shown, saved, or exported. Such a link is never saved, so
after a reload it has to be pasted again (**Paste link again**). A link that has expired can be
replaced without removing the file from the queue (**Replace link**). By default, exports include
the source link without those parameters; **Source link** in the export options leaves it out.

**Local addresses.** Links to this device or your local network (such as `http://localhost` or
`http://192.168.1.10`) are refused by default, before anything is requested, so a pasted link cannot
point your browser at a router or printer. A download that a website redirects to such an address is
refused too, though only once the browser has followed the redirect. To import from a server you run
yourself, turn on **Allow links to this device and the local network** in Settings. The published
site is served over HTTPS, so there plain `http://` links work only for this device (`localhost` or
`127.0.0.1`); other addresses need `https://`.

### Troubleshooting

| Message                                                                         | What to do                                                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Your browser could not retrieve this media."                                   | The host may not allow downloads from other websites, may need a sign-in, or may be down. Download the file yourself and add it with Upload files, or use the companion. |
| "This link opened a web page, not a video or audio file."                       | Use the link to the file itself, not to the page that plays it.                                                                                                          |
| "This is a YouTube video page, not a direct media file." (or another site)      | Import from that site is not supported. Upload a copy you are allowed to download.                                                                                       |
| "This link has expired or is no longer valid."                                  | Get a new link where you found it, then use **Replace link**.                                                                                                            |
| "This link requires signing in" or "The host denied access"                     | The file is not public. Transcriber does not sign in or send cookies.                                                                                                    |
| "…a format Transcriber cannot read."                                            | Convert the file to MP4, WebM, MP3, or WAV.                                                                                                                              |
| "The download was interrupted…" or "stopped when the page closed"               | Select **Resume download** or **Retry import**.                                                                                                                          |
| "There is not enough browser storage…" or "…downloads of up to 1 GB in memory…" | Free up space, or download the file yourself and add it with Upload files.                                                                                               |

Problems with the companion are covered in [its own guide](companion/README.md#troubleshooting).

## The companion (optional)

A web page may only read files from websites that allow it, and it cannot find the recording behind
a page that plays it. The companion is a small app, part of this repository, that runs on your own
computer and has neither limit. It retrieves the recording, takes out the sound, and hands that to
the page, where it joins the queue and is transcribed in your browser like any other file.

You do not need it for files from your computer or for links that already work.

**What it adds**

- Pages of recordings on [Internet Archive](https://archive.org) and
  [Wikimedia Commons](https://commons.wikimedia.org). The title and the creator become part of the
  transcript.
- Direct links to files on websites that do not allow downloads from other sites. The queue then
  offers **Retry with companion**.
- Direct links to files in formats that browsers cannot read, such as AVI, Windows Media, or AIFF.

It refuses everything else: YouTube and other video platforms, playlists, live streams, and anything
that needs a sign-in, a payment, or a way around copy protection. **Only import recordings you are
allowed to download and transcribe.**

**Getting started**

1. Install [Python](https://www.python.org/downloads/) 3.11 or newer and
   [FFmpeg](https://ffmpeg.org/download.html), and get a copy of this repository.
2. In its `companion` folder, double-click `start.cmd` (Windows) or run `./start.sh` (macOS and
   Linux). The first start installs what it needs into that folder.
3. On the website, choose **Import from URL** and select **Connect companion**. Your browser asks
   whether the site may access apps on this device; choose **Allow**.
4. Type the code from the companion's window. Now paste a link.

The [companion's guide](companion/README.md) has the steps for each system, all options, and how to
update and remove it.

**Browsers.** Chrome and Firefox work, and Edge should. Safari does not let websites talk to apps on
the same computer; there, the companion can save the sound to a file that you add with **Upload
files**. [What has been tested](docs/companion.md#results) is listed in detail.

**Privacy and safety.** The companion listens on your computer only, answers no website but this one,
and that only after you typed its code. It contacts the website a link leads to and no one else, uses
none of your cookies or accounts, and deletes its files once the page has them. It retrieves nothing
on its own and never updates itself. [docs/companion.md](docs/companion.md) covers how it works, its
protocol, the threats it was built against, and what it does not protect against.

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
- **Imports from links too.** Importing a generated four-hour recording (460.8 MB) from a local
  server, the import worker held at most 1.3 MB, about the same as for one hour (measured in
  headless Chromium on a different desktop, with an AMD Ryzen 9 9950X).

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

Importing from links (version 2.0) was checked with its browser tests, against the production
build and a local media server. They all pass in Chromium 159 and Firefox 159 (the memory
measurement runs only in Chromium, and the accessibility checks are left out in Playwright's
Firefox, which crashes during them). In WebKit 27.2 for Windows, links download and are
identified, and the tests for failed links, cancelling, and resuming pass; but that build cannot
save downloads to the private file system, so it keeps them in memory (and the reload test is
skipped), and it cannot decode AAC or Opus audio, so the tests that transcribe such files fail.

The companion (version 2.1) works in Chrome 159 and Firefox 159; see
[its results](docs/companion.md#results).

Safari, Edge, and mobile browsers have not been tested yet. Playwright's WebKit for Windows lacks
codecs that Safari includes, so its results say little about Safari.

## Screenshots

| Adding files                                                              | Exporting                                                                   |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| ![Light theme with three files waiting](docs/screenshots/start-light.png) | ![Export options with a Markdown preview](docs/screenshots/export-dark.png) |

![Importing from links: one file imported, one downloading, and an expired link explained](docs/screenshots/url-import-dark.png)

![Importing with the companion: a recording from Wikimedia Commons is transcribed, and one from Internet Archive is being retrieved](docs/screenshots/companion-queue-dark.png)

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
- Importing from links only works with direct links to files on websites that allow other sites
  to download them (CORS). The companion adds files on other websites and pages on Internet Archive
  and Wikimedia Commons. Other video pages, playlists, and links that need a sign-in are not
  supported. A download can continue after an interruption only if the website supports range
  requests and the file has not changed.
- The companion has no installer yet: it needs Python and FFmpeg, and is started by hand. It has its
  [own list of limits](docs/companion.md#what-can-get-in-the-way), for example behind some VPN
  programs and company networks.
- In browsers without the origin private file system, imports are kept in memory, limited to 1 GB,
  and lost when the page closes.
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

The browser tests start a local media server (`tests/e2e/support/media-server.mjs`) for the URL
import tests; nothing is fetched from the internet except the model files on the first run.

The companion is a Python package of its own in [`companion/`](companion), with
[its own checks](companion/README.md#development).

See [CONTRIBUTING.md](CONTRIBUTING.md) for all checks and guidelines,
[docs/architecture.md](docs/architecture.md) and [docs/companion.md](docs/companion.md) for how it
works, and [docs/roadmap.md](docs/roadmap.md) for what may come next.

Pushing to `main` deploys the site to GitHub Pages through
[.github/workflows/deploy.yml](.github/workflows/deploy.yml).

## Privacy and security

See [SECURITY.md](SECURITY.md) for how Transcriber protects your data and how to report a
vulnerability.

## License

Transcriber is released under the [MIT License](LICENSE). It builds on open-source software and
OpenAI's Whisper models; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
