import { describe, expect, it } from 'vitest';
import { cleanFileName, filenameFromDisposition, filenameFromUrl, mediaFileName } from './filename';

describe('cleanFileName', () => {
  it('removes path separators, reserved and invisible characters', () => {
    expect(cleanFileName('../../etc/passwd')).toBe('etc passwd');
    expect(cleanFileName('a:b*c?d"e<f>g|h.mp4')).toBe('a b c d e f g h.mp4');
    expect(cleanFileName('‮gnp.exe')).toBe('gnp.exe');
    expect(cleanFileName('  ..hidden.  ')).toBe('hidden');
    expect(cleanFileName('...')).toBe('');
  });

  it('shortens long names but keeps the extension', () => {
    const name = cleanFileName(`${'x'.repeat(300)}.webm`);
    expect(name.length).toBeLessThanOrEqual(150);
    expect(name.endsWith('.webm')).toBe(true);
  });
});

describe('filenameFromDisposition', () => {
  it('prefers the UTF-8 file name', () => {
    expect(
      filenameFromDisposition(
        `attachment; filename="fallback.mp4"; filename*=UTF-8''Caf%C3%A9%20talk.mp4`,
      ),
    ).toBe('Café talk.mp4');
  });

  it('reads quoted and unquoted names', () => {
    expect(filenameFromDisposition('attachment; filename="My \\"best\\" talk.mp3"')).toBe(
      'My "best" talk.mp3',
    );
    expect(filenameFromDisposition('inline; filename=recording.wav')).toBe('recording.wav');
  });

  it('falls back to the plain name when the UTF-8 form is malformed', () => {
    expect(
      filenameFromDisposition(`attachment; filename*=UTF-8''%E0%A4%A; filename="ok.mp4"`),
    ).toBe('ok.mp4');
  });

  it('returns null without a name', () => {
    expect(filenameFromDisposition(null)).toBeNull();
    expect(filenameFromDisposition('attachment')).toBeNull();
  });
});

describe('filenameFromUrl', () => {
  it('decodes the last path segment and ignores the query', () => {
    expect(filenameFromUrl('https://cdn.example.com/media/My%20Talk.mp4?token=abc')).toBe(
      'My Talk.mp4',
    );
    expect(filenameFromUrl('https://example.com/audio/episode-12/')).toBe('episode-12');
  });

  it('takes the name of the file from a page about it on Wikimedia Commons', () => {
    const page = 'https://commons.wikimedia.org/wiki/File:Kennedy_berliner.ogg';
    expect(filenameFromUrl(page)).toBe('Kennedy_berliner.ogg');
    expect(filenameFromUrl('https://commons.wikimedia.org/wiki/File:')).toBe('File:');
  });

  it('keeps a segment with malformed escapes as it is', () => {
    expect(filenameFromUrl('https://example.com/100%.mp3')).toBe('100%.mp3');
  });

  it('returns null without a path', () => {
    expect(filenameFromUrl('https://example.com/')).toBeNull();
    expect(filenameFromUrl('not a url')).toBeNull();
  });
});

describe('mediaFileName', () => {
  const base = { disposition: null, finalUrl: null, host: 'example.com', container: 'mp4' };

  it('prefers the server name, then the final address, then the link', () => {
    expect(
      mediaFileName({
        ...base,
        disposition: 'attachment; filename="Server name.mp4"',
        finalUrl: 'https://cdn.example.com/final.mp4',
        url: 'https://example.com/link.mp4',
      }),
    ).toBe('Server name.mp4');
    expect(
      mediaFileName({
        ...base,
        finalUrl: 'https://cdn.example.com/final.mp4',
        url: 'https://example.com/download?id=7',
      }),
    ).toBe('final.mp4');
    expect(mediaFileName({ ...base, url: 'https://example.com/media/talk.mp4' })).toBe('talk.mp4');
  });

  it('adds an extension from the recognized container when the name has none', () => {
    expect(mediaFileName({ ...base, url: 'https://example.com/download' })).toBe('download.mp4');
    expect(mediaFileName({ ...base, url: 'https://example.com/watch.php?v=1' })).toBe(
      'watch.php.mp4',
    );
    expect(
      mediaFileName({ ...base, container: 'matroska', url: 'https://example.com/stream' }),
    ).toBe('stream.mkv');
    expect(mediaFileName({ ...base, container: 'adts', url: 'https://example.com/radio' })).toBe(
      'radio.aac',
    );
  });

  it('keeps a media extension the link already has', () => {
    expect(mediaFileName({ ...base, url: 'https://example.com/episode.m4a' })).toBe('episode.m4a');
  });

  it('names media from its host when the link has no usable name', () => {
    expect(mediaFileName({ ...base, url: 'https://example.com/' })).toBe(
      'Media from example.com.mp4',
    );
    expect(mediaFileName({ ...base, container: null, url: 'https://example.com/' })).toBe(
      'Media from example.com',
    );
  });
});
