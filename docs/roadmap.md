# Roadmap

Version 2.1, the [companion](companion.md) for media that a browser cannot download by itself, is
complete. These are the directions being considered after it. **None of these is available**, and none
is promised: plans can change or be dropped. What works today is described in the
[README](../README.md).

Every item keeps the project's rules: transcription stays on the device, there is no Transcriber
server, and nothing works around access controls, DRM, sign-ins, or a website's terms.

| Version | Idea                              | What it would add                                                                                                                              |
| ------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 2.2     | Platforms, playlists, and batches | More sources for the companion, playlists, and many links at once. See [below](#version-22).                                                   |
| 2.3     | Caption import                    | Using captions or subtitles that come with a recording, where they are available, alongside or instead of transcription.                       |
| 2.4     | Browser extension                 | Handing media from a browser extension (such as MediaGrab) to the site, so the queue receives files the extension retrieved.                   |
| 2.5     | Packaging                         | Installing Transcriber as an app, for example as a progressive web app, and installers for the companion, which today needs Python and FFmpeg. |

Two things are ready for this. New ways to import plug in as providers
(`src/lib/import/providers.ts`), and the queue only ever receives the retrieved file, whichever
provider fetched it. And the companion lists the websites it supports in one place
(`companion/src/transcriber_companion/sources.py`), each with the links it accepts and the one yt-dlp
extractor that may handle them; `src/lib/companion/pages.ts` is the website's side of that list.

## Version 2.2

Planned, not started:

- **More platforms, where they permit it.** Before a platform is added, its terms, its technical
  restrictions, and its rules for programs are researched and written down, with the decision. A
  platform that forbids downloading, or that would need a sign-in, cookies, or a way around a
  restriction, is not added. The user still needs the right to download the recording.
- **Playlists.** One link that leads to several recordings, which the user can look through and choose
  from before anything is downloaded. Today such links are refused. This needs a new version of the
  companion's protocol, which now has one recording per import.
- **Batches.** Today, a list of links can be added at once, and each becomes an item of its own.
  Batches would keep them together: progress, failures, and total size for the whole list, which can be
  stopped, retried, and exported as one, playlists included.
- **Details before downloading.** Title, creator, duration, size, and license where the platform names
  them, so that a wrong link is noticed before it is retrieved.
- **A queue that copes with many items.** Limits per website, waiting when a website asks for it,
  retries that do not start over, and continuing after a reload or a restart of the companion, without
  one item holding up the others.

## An address of its own

The website shares `https://quangshuynh.github.io` with every other project published there, and
browsers treat them all as one website
([what follows from this](companion.md#what-it-does-not-protect-against)). It stays there for now. An address of its own
would separate it, without buying a domain. These free ones are on the
[public suffix list](https://publicsuffix.org/), so browsers keep each apart from its neighbors
(checked in December 2026):

| Address                                                                       | Cost and limits                                                                                                                                                                             | Fit                                                                                                                            |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `<organization>.github.io`, a free GitHub organization with only this project | Free for public repositories, [100 GB a month (soft limit)](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits), as now                                 | Best: the same workflow and limits. No pages of other projects as long as none is published there                              |
| `<project>.pages.dev`, Cloudflare Pages                                       | Free, 500 builds a month, [25 MiB per file](https://developers.cloudflare.com/pages/platform/limits/)                                                                                       | Not as it is: the speech recognition runtime is one file of 25.6 MiB. It could set security headers, which GitHub Pages cannot |
| `<project>.netlify.app`, Netlify                                              | Free, [300 credits a month](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/); the site pauses when they are used up | Possible, but popular months could take the site down. It could set security headers                                           |

A GitHub organization would change the least. Whichever is chosen, a move has to deal with three things:

- Everything stored in the browser belongs to the old address: transcripts, settings, and downloaded
  models. Users would need to export their transcripts first, so the old address has to stay up for a
  while and say so.
- The companion only answers the address it knows. It would need a new version, and an old one would
  have to be started with `--origin`.
- The browser's permission to contact the companion has to be given again.
