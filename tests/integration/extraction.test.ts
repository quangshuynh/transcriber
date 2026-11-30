import { describe, expect, it } from 'vitest';
import {
  ExtractionSession,
  MediaDecodeError,
  type DecoderFactory,
  type DecoderLike,
} from '../../src/lib/audio/extraction';
import type { AlignedPiece } from '../../src/lib/audio/timeline';
import { probeMedia } from '../../src/lib/media/probe';
import { fixtureBlob, fixturePath } from '../helpers/fixtures';
import { makeWavBlob, readPcm16Wav } from '../helpers/wav';

const RATE = 16000;

async function trackOf(blob: Blob): Promise<number> {
  const probe = await probeMedia(blob);
  if (!probe.ok || probe.info.defaultAudioTrackId === null) throw new Error('probe failed');
  return probe.info.defaultAudioTrackId;
}

function stereoSine(sampleRate: number, seconds: number, freq: number): Float32Array[] {
  const frames = Math.round(sampleRate * seconds);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const value = 0.4 * Math.sin((2 * Math.PI * freq * i) / sampleRate);
    left[i] = value;
    right[i] = value;
  }
  return [left, right];
}

describe('ExtractionSession (real decoding)', () => {
  it('returns windows identical to the source for 16 kHz input', async () => {
    const blob = await fixtureBlob('speech.wav');
    const reference = readPcm16Wav(fixturePath('speech.wav')).samples;
    const session = await ExtractionSession.open(blob, await trackOf(blob), { startSec: 0 });
    try {
      const first = await session.read(0, 5 * RATE);
      expect(first.pcm.length).toBe(5 * RATE);
      expect(first.eof).toBe(false);
      expect(first.analysis.silent).toBe(false);
      const second = await session.read(4 * RATE, 10 * RATE);
      expect(second.pcm.length).toBe(7 * RATE);
      expect(second.eof).toBe(true);
      for (const i of [0, 1, 1000, 50_000]) {
        expect(second.pcm[i]).toBeCloseTo(reference[4 * RATE + i] ?? Number.NaN, 4);
      }
      expect(second.damagedRanges).toEqual([]);
    } finally {
      session.close();
    }
  });

  it('resamples 44.1 kHz stereo to 16 kHz mono with the right length and content', async () => {
    const blob = makeWavBlob(stereoSine(44100, 12, 440), 44100);
    const session = await ExtractionSession.open(blob, await trackOf(blob), { startSec: 0 });
    try {
      const window = await session.read(0, 30 * RATE);
      expect(window.eof).toBe(true);
      expect(Math.abs(window.pcm.length - 12 * RATE)).toBeLessThanOrEqual(1);
      let maxError = 0;
      for (let n = RATE; n < 11 * RATE; n++) {
        const ideal = 0.4 * Math.sin((2 * Math.PI * 440 * n) / RATE);
        maxError = Math.max(maxError, Math.abs((window.pcm[n] ?? 0) - ideal));
      }
      // 16-bit quantization of the source limits accuracy to about 1e-4.
      expect(maxError).toBeLessThan(2e-3);
    } finally {
      session.close();
    }
  });

  it('keeps memory bounded and decoding close behind the reader (backpressure)', async () => {
    // 3 minutes at 48 kHz: larger than the 20 s buffer used here.
    const blob = makeWavBlob(stereoSine(48000, 180, 300), 48000);
    const session = await ExtractionSession.open(blob, await trackOf(blob), {
      startSec: 0,
      capacitySec: 20,
      readAheadSec: 5,
    });
    try {
      let start = 0;
      let reads = 0;
      let peakMemory = 0;
      for (;;) {
        const window = await session.read(start, 5 * RATE);
        reads += 1;
        peakMemory = Math.max(peakMemory, window.memoryBytes);
        // The decoder never runs more than the buffer capacity ahead of the reader.
        expect(window.decodedUntilSec - start / RATE).toBeLessThanOrEqual(21);
        expect(window.bufferedSamples).toBeLessThanOrEqual(20 * RATE);
        if (window.eof) break;
        start += 5 * RATE;
      }
      expect(reads).toBe(36);
      expect(peakMemory).toBeLessThan(20 * RATE * 4 + 1024 * 1024);
    } finally {
      session.close();
    }
  });

  it('starts from a checkpoint and can jump ahead', async () => {
    const blob = await fixtureBlob('speech.wav');
    const reference = readPcm16Wav(fixturePath('speech.wav')).samples;
    const session = await ExtractionSession.open(blob, await trackOf(blob), { startSec: 2 });
    try {
      const first = await session.read(2 * RATE, RATE);
      expect(first.pcm[0]).toBeCloseTo(reference[2 * RATE] ?? Number.NaN, 4);
      const later = await session.read(9 * RATE, RATE);
      expect(later.pcm[100]).toBeCloseTo(reference[9 * RATE + 100] ?? Number.NaN, 4);
      await expect(session.read(3 * RATE, RATE)).rejects.toThrow(RangeError);
    } finally {
      session.close();
    }
  });
});

/** A decoder that emits 0.1 s chunks of 16 kHz audio and fails at chosen positions. */
function fakeDecoderFactory(totalSec: number, failAt: Set<number>): DecoderFactory {
  return async (startSec, endSec) => {
    let position = startSec;
    const end = Math.min(endSec ?? totalSec, totalSec);
    const decoder: DecoderLike = {
      get positionSec() {
        return position;
      },
      discontinuities: [],
      close: () => undefined,
      next: async (): Promise<AlignedPiece[] | null> => {
        if (position >= end - 1e-9) return null;
        const step = Math.round(position * 10);
        if (failAt.has(step)) {
          failAt.delete(step);
          throw new Error('corrupt packet');
        }
        const piece: AlignedPiece = {
          kind: 'audio',
          atSec: position,
          sampleRate: RATE,
          data: new Float32Array(RATE / 10).fill(0.5),
        };
        position = Math.round((position + 0.1) * 1e6) / 1e6;
        return [piece];
      },
    };
    return decoder;
  };
}

describe('ExtractionSession error recovery', () => {
  it('skips undecodable packets, fills them with silence, and reports them', async () => {
    const session = await ExtractionSession.fromFactory(fakeDecoderFactory(10, new Set([30])), {
      startSec: 0,
    });
    const window = await session.read(0, 10 * RATE);
    expect(window.damagedRanges).toEqual([{ startSec: 3, endSec: 3.5 }]);
    expect(window.pcm.length).toBe(10 * RATE);
    // Audio before and after the damage is intact; the damaged half second is silent.
    expect(window.pcm[2.9 * RATE]).toBeCloseTo(0.5, 5);
    expect(window.pcm[3.2 * RATE]).toBe(0);
    expect(window.pcm[3.6 * RATE]).toBeCloseTo(0.5, 5);
    session.close();
  });

  it('gives up with a clear error when a file keeps failing', async () => {
    const failures = new Set(Array.from({ length: 100 }, (_, i) => i));
    const session = await ExtractionSession.fromFactory(fakeDecoderFactory(1000, failures), {
      startSec: 0,
      maxDecodeErrors: 3,
    });
    await expect(session.read(0, 30 * RATE)).rejects.toBeInstanceOf(MediaDecodeError);
    session.close();
  });

  it('stops promptly once closed', async () => {
    const session = await ExtractionSession.fromFactory(fakeDecoderFactory(100, new Set()), {
      startSec: 0,
    });
    session.close();
    await expect(session.read(0, RATE)).rejects.toThrow(/stopped/);
  });
});
