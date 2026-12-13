import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fixturePath } from '../../../tests/helpers/fixtures';
import { SNIFF_BYTES, sniffContent } from './sniff';

function head(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fixturePath(name)).subarray(0, SNIFF_BYTES));
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function binary(...parts: (number[] | string)[]): Uint8Array {
  const chunks = parts.map((part) =>
    typeof part === 'string' ? Array.from(part, (char) => char.charCodeAt(0)) : part,
  );
  return new Uint8Array(chunks.flat());
}

describe('sniffContent', () => {
  it.each([
    ['speech.mp4', 'mp4'],
    ['speech.m4a', 'mp4'],
    ['speech.m4v', 'mp4'],
    ['speech.mov', 'mov'],
    ['speech.mkv', 'matroska'],
    ['speech.webm', 'webm'],
    ['speech.mp3', 'mp3'],
    ['speech.wav', 'wav'],
    ['speech.ogg', 'ogg'],
    ['speech.flac', 'flac'],
    ['speech.aac', 'adts'],
    ['truncated.mp4', 'mp4'],
  ])('recognizes %s as %s media', (name, container) => {
    expect(sniffContent(head(name))).toEqual({ kind: 'media', container });
  });

  it('names media in containers the demuxer cannot read', () => {
    expect(sniffContent(head('sample.avi'))).toEqual({ kind: 'unsupported-media', name: 'AVI' });
    expect(sniffContent(binary('FORM', [0, 0, 0, 0], 'AIFF'))).toEqual({
      kind: 'unsupported-media',
      name: 'AIFF',
    });
  });

  it('treats a text file with a media extension as a document', () => {
    expect(sniffContent(head('not-media.mp4'))).toEqual({ kind: 'document', document: 'text' });
  });

  it.each([
    ['<!DOCTYPE html><html><head><title>Not found</title>', 'html'],
    ['﻿\n\n   <html lang="en"><body>Sign in</body></html>', 'html'],
    ['<!-- error --><html>', 'html'],
    ['<div class="error">Access denied</div>', 'html'],
    ['<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>', 'xml'],
    ['<?xml version="1.0"?><rss version="2.0"><channel>', 'xml'],
    ['<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'image'],
    ['{"error":"not found"}', 'json'],
    ['[1, 2, 3]', 'json'],
    ['Forbidden', 'text'],
    ['#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10,\nsegment0.ts', 'playlist'],
    [
      '<?xml version="1.0" encoding="UTF-8"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">',
      'playlist',
    ],
  ])('recognizes %j as a %s document', (text, document) => {
    expect(sniffContent(bytesOf(text))).toEqual({ kind: 'document', document });
  });

  it.each([
    ['PDF', binary('%PDF-1.7\n', [0xe2, 0xe3, 0xcf, 0xd3])],
    ['PNG', binary([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a])],
    ['JPEG', binary([0xff, 0xd8, 0xff, 0xe0])],
    ['GIF', binary('GIF89a')],
    ['WebP', binary('RIFF', [0, 0, 0, 0], 'WEBPVP8 ')],
    ['AVIF', binary([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0])],
    ['HEIC', binary([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0])],
  ])('recognizes a %s file as an image or document', (_name, bytes) => {
    const result = sniffContent(bytes);
    expect(result.kind).toBe('document');
  });

  it.each([
    ['ZIP', binary('PK', [3, 4, 20, 0])],
    ['gzip', binary([0x1f, 0x8b, 8, 0])],
    ['RAR', binary('Rar!', [0x1a, 7, 0])],
    ['7z', binary('7z', [0xbc, 0xaf, 0x27, 0x1c])],
  ])('recognizes a %s archive', (_name, bytes) => {
    expect(sniffContent(bytes)).toEqual({ kind: 'document', document: 'archive' });
  });

  it('recognizes a QuickTime file that starts without a file type box', () => {
    expect(sniffContent(binary([0, 0, 0, 8], 'wide', [0, 0, 0, 0], 'mdat'))).toEqual({
      kind: 'media',
      container: 'mov',
    });
  });

  it('recognizes an MPEG transport stream only with two packet sync bytes', () => {
    const packets = new Uint8Array(400);
    packets[0] = 0x47;
    packets[188] = 0x47;
    expect(sniffContent(packets)).toEqual({ kind: 'media', container: 'mpegts' });
    // A lone "G" is text, not a transport stream.
    expect(sniffContent(bytesOf('Gone'))).toEqual({ kind: 'document', document: 'text' });
  });

  it('tells MP3 frames from AAC (ADTS) frames', () => {
    expect(sniffContent(binary([0xff, 0xfb, 0x90, 0x64]))).toEqual({
      kind: 'media',
      container: 'mp3',
    });
    expect(sniffContent(binary([0xff, 0xf1, 0x50, 0x80]))).toEqual({
      kind: 'media',
      container: 'adts',
    });
  });

  it('leaves unrecognized binary data to the demuxer', () => {
    const noise = new Uint8Array(SNIFF_BYTES);
    for (let index = 0; index < noise.length; index++) noise[index] = (index * 37 + 11) % 256;
    noise[0] = 0x00;
    expect(sniffContent(noise)).toEqual({ kind: 'unknown' });
    expect(sniffContent(new Uint8Array(0))).toEqual({ kind: 'unknown' });
  });
});
