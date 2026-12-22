import { describe, expect, it } from 'vitest';
import { sanitizeDisplayName, stripUnsafeCharacters } from './sanitize';
import { getExtension, guessMediaKind } from '../files/kinds';

describe('sanitizeDisplayName', () => {
  it('keeps ordinary and international names intact', () => {
    expect(sanitizeDisplayName('Interview — Café (final).mp4')).toBe(
      'Interview — Café (final).mp4',
    );
    expect(sanitizeDisplayName('会议记录 2026.m4a')).toBe('会议记录 2026.m4a');
    expect(sanitizeDisplayName('emoji 🎙️ notes.wav')).toBe('emoji 🎙️ notes.wav');
  });

  it('removes bidirectional overrides that disguise extensions', () => {
    expect(sanitizeDisplayName('invoice\u202Egpj.exe')).toBe('invoicegpj.exe');
  });

  it('removes control characters and collapses whitespace', () => {
    expect(sanitizeDisplayName('a\u0000b\u0007c\n\nd   e')).toBe('abc d e');
  });

  it('falls back when nothing printable remains', () => {
    expect(sanitizeDisplayName('\u202E\u0000 ')).toBe('Untitled file');
  });

  it('keeps zero-width characters inside words, but not a name made only of them', () => {
    expect(sanitizeDisplayName('می\u200cخواهم.mp3')).toBe('می\u200cخواهم.mp3');
    expect(sanitizeDisplayName(' \u200b\ufeff ')).toBe('Untitled file');
  });

  it('does not treat HTML as markup (escaping is left to React)', () => {
    expect(sanitizeDisplayName('<img src=x onerror=alert(1)>.mp4')).toBe(
      '<img src=x onerror=alert(1)>.mp4',
    );
  });

  it('strips unsafe characters while keeping line breaks', () => {
    expect(stripUnsafeCharacters('line one\nline\u202E two\u0000')).toBe('line one\nline two');
  });
});

describe('file kinds', () => {
  it('reads extensions case-insensitively and ignores dotfiles', () => {
    expect(getExtension('Movie.MP4')).toBe('mp4');
    expect(getExtension('archive.tar.gz')).toBe('gz');
    expect(getExtension('.hidden')).toBe('');
    expect(getExtension('noext')).toBe('');
    expect(getExtension('C:\\videos\\clip.mov')).toBe('mov');
  });

  it('guesses media kind from MIME type first, then extension', () => {
    expect(guessMediaKind({ name: 'x.bin', type: 'video/mp4' })).toBe('video');
    expect(guessMediaKind({ name: 'x.m4a', type: '' })).toBe('audio');
    expect(guessMediaKind({ name: 'x.mkv', type: '' })).toBe('video');
    expect(guessMediaKind({ name: 'x.txt', type: 'text/plain' })).toBe('unknown');
  });
});
