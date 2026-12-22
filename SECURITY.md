# Security

## Reporting a vulnerability

Please report security problems privately through GitHub's private vulnerability reporting: open
the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public
issue for a vulnerability. Include the steps to reproduce it, the browser and version, and, if a
file is needed to trigger it, a description of the file rather than a file with private content. For
the companion, include your operating system and the versions that `start.cmd check` or
`./start.sh check` shows.

Reports are acknowledged as soon as possible. Fixes for the website are released by deploying it, and
fixes for the companion on the `main` branch, so only the currently deployed website and the latest
companion are supported.

## Security model

The website runs entirely in the browser. Its security rests on these properties:

- **No server and no uploads.** Media, audio, transcripts, and edits never leave the device. The
  page makes no requests other than downloading the static site, the speech recognition model
  files from the Hugging Face Hub, and, when the user imports from a link, that file from the
  website it points to. If the user connects [the companion](#the-companion), the page also talks to
  it, at an address of the same device. There is no telemetry, analytics, or third-party script, and
  the end-to-end tests fail if the page contacts any other host or sends data anywhere.
- **Imports from links are constrained.** On the published site, links must use `https:`, except
  links to this device (`localhost`, `127.0.0.1`). Script, data, file, and blob links and links with
  credentials are refused. Links to this device or the local network are refused before anything is
  requested unless the user allows them, so a pasted link cannot point the browser at devices on the
  user's network; a download that a website redirects to such an address is refused when it arrives
  (see the limitations below). Downloads send no cookies, saved sign-ins, or referrer, and go
  directly to the host, never through a proxy. The content of a download is identified by its bytes
  before it is stored, and inspected like a local file before it is used. Access tokens and
  signatures are removed from every link that is shown, stored, logged, or exported, and a link that
  carries them is never stored.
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
  are stored in the browser's IndexedDB for crash recovery; local media files are never stored.
  Media imported from a link is kept in the browser's origin private file system only while it is
  in the queue: it is deleted when the item is removed or its import cancelled, and media of
  finished transcripts is deleted the next time the page opens. Saved transcripts can be deleted
  individually or all at once in Settings, and history can be turned off. Access to selected
  files is only remembered when the user turns that option on, and the browser asks before the
  access is used again.

## The companion

The companion is an optional program that the user installs and starts on their own computer. It
connects a website to that computer, so it is built on the assumption that other websites, the media
it retrieves, and even its own website may misbehave:

- **Only this computer can reach it.** It listens on `127.0.0.1` and cannot be told otherwise.
- **Only one website may use it, after the user agreed.** Requests need the exact address of the
  companion, the exact origin of the website, and a session token, which the website gets for a code
  that the user reads in the companion's window. This also stops DNS rebinding and cross-site request
  forgery. Tokens are random, expire, can be revoked, and are never part of the published website.
- **It only does one thing.** It retrieves one recording per link, from a short list of sources, over
  `https:`, and never from private addresses. It uses no cookies or accounts, and has no way around
  sign-ins, payments, regional limits, or copy protection.
- **It is limited.** Sizes, disk space, memory, time, and the number of requests are bounded, its
  child processes are started without a shell, and it refuses administrator rights.
- **It cleans up.** Recordings are stored in one folder of its own, and deleted once the website has
  them.
- **It installs exact versions** of its packages, checked against their checksums, and never updates
  itself.

[docs/companion.md](docs/companion.md#security) has the complete threat model, with the tests for each
threat and [what remains](docs/companion.md#what-it-does-not-protect-against).

## Known limitations

- Model files are verified by HTTPS and the pinned commit, not by a checksum of their contents.
- The website a link points to sees the download request and the user's IP address, as with any
  download. Links to the local network are recognized by their address before anything is requested,
  with two gaps: when a website redirects a download to a local address, the browser follows the
  redirect itself, so it has already sent that request when the page sees where it led and refuses
  the response; and a public host name that resolves to a private address cannot be detected by the
  page. Some browsers add their own protections against websites reaching the local network. The
  companion checks the address of every connection instead, and has neither gap.
- Like any website, the integrity of the code depends on GitHub Pages and the repository.
- Browsers treat everything published at `https://quangshuynh.github.io` as one website. Other
  projects of the same owner there could read what Transcriber stores in the browser, share its
  permission to contact the companion, and use a companion that is connected in the same tab.
  [The roadmap](docs/roadmap.md#an-address-of-its-own) compares free addresses that would separate it.
