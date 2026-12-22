# Roadmap

Directions being considered after version 2.1. **None of these is available**, and none is
promised: plans can change or be dropped. What works today is described in the
[README](../README.md).

Every item keeps the project's rules: transcription stays on the device, there is no Transcriber
server, and nothing works around access controls, DRM, sign-ins, or a website's terms.

| Version | Idea                         | What it would add                                                                                                                                                                            |
| ------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2.2     | Platform and playlist import | More sources for the [companion](companion.md), and several recordings per link, such as playlists. Only where a platform permits it, and only for media the user has the right to download. |
| 2.3     | Caption import               | Using captions or subtitles that come with a recording, where they are available, alongside or instead of transcription.                                                                     |
| 2.4     | Browser extension            | Handing media from a browser extension (such as MediaGrab) to the site, so the queue receives files the extension retrieved.                                                                 |
| 2.5     | Packaging                    | Installing Transcriber as an app, for example as a progressive web app, and installers for the companion, which today needs Python and FFmpeg.                                               |

Two things are ready for this. New ways to import plug in as providers
(`src/lib/import/providers.ts`), and the queue only ever receives the retrieved file, whichever
provider fetched it. And the companion lists the websites it supports in one place
(`companion/src/transcriber_companion/sources.py`), each with the links it accepts and the one yt-dlp
extractor that may handle them; `src/lib/companion/pages.ts` is the website's side of that list.
