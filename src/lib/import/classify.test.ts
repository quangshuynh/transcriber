import { describe, expect, it } from 'vitest';
import { parseUrlList, summarizeBatch, type BatchEntry } from './batch';
import { classifyUrl } from './classify';
import { checkMediaUrl, type UrlRules } from './url';

const RULES: UrlRules = { allowPrivateNetwork: false, pageProtocol: 'https:' };

/** A compact description of a parsed line, for comparing whole lists. */
function batchLabel(entry: BatchEntry): string {
  if (!entry.check.ok) return `${entry.line}:${entry.check.error.code}`;
  if (entry.duplicateOf !== null) return `${entry.line}:duplicate-of-${entry.duplicateOf}`;
  return `${entry.line}:ok`;
}

function classify(link: string) {
  return classifyUrl(new URL(link));
}

describe('classifyUrl: video site pages', () => {
  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube', 'YouTube video page'],
    ['https://youtu.be/dQw4w9WgXcQ', 'youtube', 'YouTube video page'],
    ['https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=30', 'youtube', 'YouTube video page'],
    ['https://www.youtube.com/shorts/abc123', 'youtube', 'YouTube Shorts page'],
    ['https://www.youtube.com/playlist?list=PL1', 'youtube', 'YouTube playlist'],
    ['https://www.youtube.com/@channel', 'youtube', 'YouTube channel page'],
    ['https://www.youtube-nocookie.com/embed/abc', 'youtube', 'YouTube video page'],
    ['https://music.youtube.com/watch?v=abc', 'youtube', 'YouTube Music page'],
    ['https://x.com/user/status/1234567890', 'x', 'post on X'],
    ['https://twitter.com/user/status/1234567890', 'x', 'post on X'],
    ['https://mobile.twitter.com/user', 'x', 'page on X'],
    ['https://www.instagram.com/reel/Cabc/', 'instagram', 'Instagram reel'],
    ['https://www.instagram.com/p/Cabc/', 'instagram', 'Instagram post'],
    ['https://www.tiktok.com/@user/video/7300000000000000000', 'tiktok', 'TikTok video page'],
    ['https://vm.tiktok.com/ZMabc/', 'tiktok', 'TikTok video page'],
    ['https://www.facebook.com/watch/?v=123', 'facebook', 'Facebook video page'],
    ['https://www.facebook.com/reel/123', 'facebook', 'Facebook reel'],
    ['https://fb.watch/abc/', 'facebook', 'Facebook video page'],
    ['https://www.reddit.com/r/videos/comments/abc/title/', 'reddit', 'Reddit post'],
    ['https://v.redd.it/abc123', 'reddit', 'Reddit post'],
    ['https://vimeo.com/123456', 'vimeo', 'Vimeo video page'],
    ['https://player.vimeo.com/video/123456', 'vimeo', 'Vimeo video page'],
    ['https://www.twitch.tv/videos/123', 'twitch', 'Twitch video page'],
    ['https://clips.twitch.tv/SomeClip', 'twitch', 'Twitch clip page'],
    ['https://www.twitch.tv/somechannel', 'twitch', 'Twitch channel page'],
    ['https://soundcloud.com/artist/track', 'soundcloud', 'SoundCloud page'],
  ])('recognizes %s', (link, platform, pageLabel) => {
    expect(classify(link)).toMatchObject({ kind: 'platform-page', platform, pageLabel });
  });

  it('explains each page with the site name instead of trying to download it', () => {
    const check = checkMediaUrl('https://www.youtube.com/shorts/abc123', RULES);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.error.code).toBe('platform-page');
      expect(check.error.message).toBe(
        'This is a YouTube Shorts page, not a direct media file. Direct YouTube imports are not currently supported.',
      );
      expect(check.error.hint).toBe('You can upload an authorized local copy instead.');
    }
  });
});

describe('classifyUrl: direct links', () => {
  it('treats media files on a site’s media servers as direct links', () => {
    expect(classify('https://v.redd.it/abc123/DASH_720.mp4')).toMatchObject({ kind: 'direct' });
    expect(classify('https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4')).toMatchObject({
      kind: 'direct',
      mediaHint: 'video',
    });
  });

  it('is not fooled by look-alike domains', () => {
    expect(classify('https://notyoutube.com/watch?v=1').kind).toBe('direct');
    expect(classify('https://youtube.com.evil.example/watch?v=1').kind).toBe('direct');
  });

  it('reads the extension from the path, decoded, ignoring the query', () => {
    expect(classify('https://example.com/Talk%201.MP4?download=1')).toEqual({
      kind: 'direct',
      extension: 'mp4',
      mediaHint: 'video',
    });
    expect(classify('https://example.com/episode.opus')).toMatchObject({ mediaHint: 'audio' });
    expect(classify('https://example.com/download?id=7')).toEqual({
      kind: 'direct',
      extension: null,
      mediaHint: null,
    });
    expect(classify('https://example.com/page.html')).toMatchObject({
      kind: 'direct',
      extension: 'html',
      mediaHint: null,
    });
  });
});

describe('parseUrlList', () => {
  it('keeps the order, skips blank lines and comments, and checks each line alone', () => {
    const entries = parseUrlList(
      [
        'https://example.com/one.mp4',
        '',
        '# a comment',
        'not a link',
        '  https://example.com/two.mp3  ',
        'https://www.youtube.com/watch?v=1',
        'https://example.com/one.mp4',
      ].join('\r\n'),
      RULES,
    );
    expect(entries.map(batchLabel)).toEqual([
      '1:ok',
      '4:invalid-url',
      '5:ok',
      '6:platform-page',
      '7:duplicate-of-1',
    ]);
    expect(summarizeBatch(entries)).toEqual({ total: 5, valid: 2, invalid: 2, duplicates: 1 });
  });

  it('treats links that differ only by their fragment as the same link', () => {
    const entries = parseUrlList('https://a.example/x.mp4#t=1\nhttps://a.example/x.mp4', RULES);
    expect(entries[1]?.duplicateOf).toBe(1);
  });

  it('treats links with different signatures as different links', () => {
    const entries = parseUrlList(
      'https://a.example/x.mp4?token=1\nhttps://a.example/x.mp4?token=2',
      RULES,
    );
    expect(entries.map((entry) => entry.duplicateOf)).toEqual([null, null]);
  });
});
