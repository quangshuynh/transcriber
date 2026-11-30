import { describe, expect, it } from 'vitest';
import { probeMedia } from '../../src/lib/media/probe';
import type { MediaInfo } from '../../src/lib/media/types';
import { validateMedia } from '../../src/lib/media/validation';
import { fixtureBlob } from '../helpers/fixtures';

async function probeOk(name: string): Promise<MediaInfo> {
  const result = await probeMedia(await fixtureBlob(name));
  if (!result.ok) throw new Error(`${name}: ${result.problem.message}`);
  return result.info;
}

describe('probeMedia with real files', () => {
  it.each([
    ['speech.mp4', 'mp4', 'aac', true],
    ['speech.mov', 'mov', 'aac', true],
    ['speech.m4v', 'mp4', 'aac', true],
    ['speech.mkv', 'matroska', 'aac', true],
    ['speech.webm', 'webm', 'opus', true],
    ['speech.m4a', 'mp4', 'aac', false],
    ['speech.aac', 'adts', 'aac', false],
    ['speech.mp3', 'mp3', 'mp3', false],
    ['speech.ogg', 'ogg', 'opus', false],
    ['speech.flac', 'flac', 'flac', false],
    ['speech.wav', 'wav', 'pcm-s16', false],
  ])('identifies %s from its contents', async (name, container, codec, hasVideo) => {
    const info = await probeOk(name);
    expect(info.container).toBe(container);
    expect(info.hasVideo).toBe(hasVideo);
    expect(info.audioTracks).toHaveLength(1);
    expect(info.audioTracks[0]?.codec).toBe(codec);
    expect(info.defaultAudioTrackId).toBe(info.audioTracks[0]?.id);
    expect(info.durationSec).toBeGreaterThan(10.9);
    expect(info.durationSec).toBeLessThan(11.2);
    expect(info.encrypted).toBe(false);
    expect(info.truncatedAtSec).toBeNull();
  });

  it('reports sample rate and channel layout', async () => {
    const wav = await probeOk('speech.wav');
    expect(wav.audioTracks[0]).toMatchObject({ sampleRate: 16000, channels: 1, decodable: true });
    const mp4 = await probeOk('speech.mp4');
    expect(mp4.audioTracks[0]).toMatchObject({ sampleRate: 44100, channels: 2 });
    expect(mp4.videoCodec).toBe('avc');
  });

  it('lists every audio track with language, name, and the default track', async () => {
    const info = await probeOk('multi-track.mkv');
    expect(info.audioTracks.map((track) => [track.language, track.name, track.isDefault])).toEqual([
      ['eng', 'Main', true],
      ['spa', 'Tone', false],
    ]);
    expect(info.defaultAudioTrackId).toBe(info.audioTracks[0]?.id);
  });

  it('flags a video without audio', async () => {
    const info = await probeOk('no-audio.mp4');
    expect(info.audioTracks).toHaveLength(0);
    const problems = validateMedia(info, null);
    expect(problems[0]).toMatchObject({ code: 'no-audio', severity: 'error' });
  });

  it('detects encrypted (DRM) audio', async () => {
    const info = await probeOk('encrypted.mp4');
    expect(info.encrypted).toBe(true);
    expect(validateMedia(info, null)[0]?.code).toBe('encrypted');
  });

  it('detects a truncated MP4 whose media data is cut off', async () => {
    const info = await probeOk('truncated.mp4');
    expect(info.truncatedAtSec).not.toBeNull();
    expect(validateMedia(info, null).some((problem) => problem.code === 'truncated')).toBe(true);
  });

  it('explains that AVI is not supported instead of calling it corrupt', async () => {
    const result = await probeMedia(await fixtureBlob('sample.avi'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem.code).toBe('unsupported-container');
      expect(result.detectedFormat).toBe('AVI');
      expect(result.problem.hint).toMatch(/MP4|M4A/);
    }
  });

  it('rejects a text file with a video extension', async () => {
    const result = await probeMedia(await fixtureBlob('not-media.mp4'));
    expect(result).toMatchObject({ ok: false, problem: { code: 'unrecognized' } });
  });

  it('rejects an empty file', async () => {
    const result = await probeMedia(new Blob([]));
    expect(result).toMatchObject({ ok: false, problem: { code: 'empty' } });
  });
});
