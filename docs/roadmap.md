# Roadmap

Directions being considered after version 2.0. **None of these is available**, and none is
promised: plans can change or be dropped. What works today is described in the
[README](../README.md).

Every item keeps the project's rules: transcription stays on the device, there is no Transcriber
server, and nothing works around access controls, DRM, sign-ins, or a website's terms.

| Version | Idea                         | What it would add                                                                                                                                                                      |
| ------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2.1     | Local companion              | An optional program run by the user on their own computer, which the site could ask to fetch a link the browser cannot download itself (for example, a host that does not allow CORS). |
| 2.2     | Platform and playlist import | Importing from video platforms and playlists, only where a platform offers a permitted way to do so and only for media the user has the right to download.                             |
| 2.3     | Caption import               | Using captions or subtitles that come with a recording, where they are available, alongside or instead of transcription.                                                               |
| 2.4     | Browser extension            | Handing media from a browser extension (such as MediaGrab) to the site, so the queue receives files the extension retrieved.                                                           |
| 2.5     | Packaging                    | Installing Transcriber as an app, for example as a progressive web app.                                                                                                                |

The import code is built so that new sources plug in as providers (`src/lib/import/providers.ts`):
the queue only ever receives the retrieved file, whichever provider fetched it. Today the only
provider downloads direct media links.
