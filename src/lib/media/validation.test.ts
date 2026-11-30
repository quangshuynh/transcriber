import { describe, expect, it } from 'vitest';
import type { AudioTrackInfo, MediaInfo } from './types';
import { describeTrack, hasBlockingProblem, selectedTrack, validateMedia } from './validation';
import { sniffUnsupportedFormat } from './sniff';
import { channelLabel, codecLabel, sampleRateLabel } from './formats';

function track(overrides: Partial<AudioTrackInfo> = {}): AudioTrackInfo {
  return {
    id: 2,
    number: 1,
    codec: 'aac',
    internalCodec: 'mp4a',
    channels: 2,
    sampleRate: 48000,
    language: null,
    name: null,
    isDefault: true,
    decodable: true,
    durationSec: 120,
    ...overrides,
  };
}

function info(overrides: Partial<MediaInfo> = {}): MediaInfo {
  return {
    container: 'mp4',
    containerName: 'MP4',
    mimeType: 'video/mp4',
    durationSec: 120,
    hasVideo: true,
    videoCodec: 'avc',
    audioTracks: [track()],
    defaultAudioTrackId: 2,
    encrypted: false,
    truncatedAtSec: null,
    ...overrides,
  };
}

describe('validateMedia', () => {
  it('accepts a decodable audio track', () => {
    expect(validateMedia(info(), 2)).toEqual([]);
  });

  it('distinguishes container support from codec support', () => {
    const problems = validateMedia(
      info({ audioTracks: [track({ codec: 'eac3', decodable: false })] }),
      2,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ code: 'unsupported-codec', severity: 'error' });
    expect(problems[0]?.message).toContain('E-AC-3');
    expect(problems[0]?.hint).toContain('not supported by browsers');
  });

  it('suggests converting to a format other than the one the browser cannot decode', () => {
    const hint = (codec: string) =>
      validateMedia(info({ audioTracks: [track({ codec, decodable: false })] }), 2)[0]?.hint;
    expect(hint('aac')).toContain('convert the audio to MP3 or WAV');
    expect(hint('mp3')).toContain('convert the audio to AAC (M4A) or WAV');
    expect(hint('opus')).toContain('convert the audio to AAC (M4A), MP3, or WAV');
  });

  it('names unknown codecs by their container tag', () => {
    const problems = validateMedia(
      info({ audioTracks: [track({ codec: null, internalCodec: 'samr', decodable: false })] }),
      2,
    );
    expect(problems[0]?.message).toContain('samr');
  });

  it('validates the selected track, not just the default one', () => {
    const media = info({
      audioTracks: [
        track(),
        track({ id: 3, number: 2, codec: 'dts', decodable: false, isDefault: false }),
      ],
    });
    expect(validateMedia(media, 2)).toEqual([]);
    expect(validateMedia(media, 3)[0]?.code).toBe('unsupported-codec');
  });

  it('reports encryption before anything else', () => {
    const problems = validateMedia(info({ encrypted: true, audioTracks: [] }), null);
    expect(problems.map((problem) => problem.code)).toEqual(['encrypted']);
  });

  it('warns but does not block for unknown length or truncation', () => {
    const problems = validateMedia(info({ durationSec: null }), 2);
    expect(problems.map((problem) => problem.code)).toEqual(['unknown-duration']);
    expect(hasBlockingProblem(problems)).toBe(false);

    const truncated = validateMedia(info({ truncatedAtSec: 41.5 }), 2);
    expect(truncated[0]?.message).toContain('00:00:41');
    expect(hasBlockingProblem(truncated)).toBe(false);
  });

  it('orders errors before warnings', () => {
    const problems = validateMedia(
      info({ durationSec: null, audioTracks: [track({ decodable: false })] }),
      2,
    );
    expect(problems.map((problem) => problem.severity)).toEqual(['error', 'warning']);
  });

  it('falls back to the default track when the selection is unknown', () => {
    const media = info({
      audioTracks: [track({ id: 7 }), track({ id: 9 })],
      defaultAudioTrackId: 9,
    });
    expect(selectedTrack(media, 123)?.id).toBe(9);
    expect(selectedTrack(media, null)?.id).toBe(9);
  });

  it('describes tracks for the track picker', () => {
    expect(
      describeTrack(track({ number: 2, name: 'Commentary', language: 'spa', codec: 'opus' })),
    ).toBe('Track 2, Commentary, SPA, Opus');
  });
});

describe('sniffUnsupportedFormat', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('recognizes AVI and other formats the demuxer cannot read', () => {
    expect(sniffUnsupportedFormat(bytes('RIFF\u0000\u0000\u0000\u0000AVI LIST'))).toBe('avi');
    expect(sniffUnsupportedFormat(bytes('FLV\u0001'))).toBe('flv');
    expect(
      sniffUnsupportedFormat(new Uint8Array([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])),
    ).toBe('asf');
    expect(sniffUnsupportedFormat(new Uint8Array([0, 0, 1, 0xba, 0x44]))).toBe('mpeg-ps');
  });

  it('does not mistake WAV (also RIFF) for AVI', () => {
    expect(sniffUnsupportedFormat(bytes('RIFF\u0000\u0000\u0000\u0000WAVEfmt '))).toBeNull();
  });
});

describe('format labels', () => {
  it('labels sample rates without misleading rounding', () => {
    expect(sampleRateLabel(44100)).toBe('44.1 kHz');
    expect(sampleRateLabel(22050)).toBe('22.05 kHz');
    expect(sampleRateLabel(48000)).toBe('48 kHz');
    expect(sampleRateLabel(0)).toBe('unknown rate');
  });

  it('labels codecs and channel layouts', () => {
    expect(codecLabel('pcm-s24')).toBe('PCM');
    expect(codecLabel('eac3')).toBe('E-AC-3 (Dolby Digital Plus)');
    expect(codecLabel(null)).toBe('Unknown codec');
    expect(channelLabel(1)).toBe('mono');
    expect(channelLabel(6)).toBe('5.1');
    expect(channelLabel(3)).toBe('3 channels');
  });
});
