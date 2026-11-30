# Test fixtures

## Source recording

`source/jfk.flac` is an 11-second excerpt of President John F. Kennedy's inaugural address
(20 January 1961): "And so, my fellow Americans, ask not what your country can do for you, ask
what you can do for your country." The speech is a work of the United States federal government
and is in the public domain. The file is the same clip OpenAI uses in the Whisper test suite
(`tests/jfk.flac` in <https://github.com/openai/whisper>).

## Generated media

Everything in `media/` is derived from that clip, or synthesized by ffmpeg (solid-color video,
test patterns, silence, and a sine tone), by running:

```sh
node scripts/make-fixtures.mjs
```

| File                                                  | Purpose                                                  |
| ----------------------------------------------------- | -------------------------------------------------------- |
| `speech.mp4`, `.mov`, `.m4v`, `.mkv`                  | H.264 video with AAC audio in each container             |
| `speech.webm`                                         | VP9 video with Opus audio                                |
| `speech.m4a`, `.aac`, `.mp3`, `.ogg`, `.flac`, `.wav` | Audio-only formats (AAC, ADTS AAC, MP3, Opus, FLAC, PCM) |
| `speech-gaps.m4a`                                     | 5 s silence, speech, 10 s silence, speech (about 37 s)   |
| `multi-track.mkv`                                     | Two audio tracks with language tags (speech and a tone)  |
| `no-audio.mp4`                                        | Video without an audio track                             |
| `encrypted.mp4`                                       | CENC-encrypted audio (cannot be decoded without the key) |
| `sample.avi`                                          | AVI container, which the in-browser demuxer cannot read  |
| `truncated.mp4`                                       | The first 35% of `speech.mp4`, simulating a cut-off file |
| `not-media.mp4`                                       | A text file with a video extension                       |

Long recordings for benchmarks are generated on demand and are never committed.
