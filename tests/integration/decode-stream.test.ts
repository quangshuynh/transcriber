import { describe, expect, it } from 'vitest';
import { AudioDecodeStream } from '../../src/lib/audio/decode-stream';
import { openInput, probeMedia } from '../../src/lib/media/probe';
import { fixtureBlob, fixturePath } from '../helpers/fixtures';
import { readPcm16Wav } from '../helpers/wav';

/** Decodes a whole stream and concatenates the aligned output. */
async function decodeAll(stream: AudioDecodeStream): Promise<Float32Array> {
  const chunks: Float32Array[] = [];
  let total = 0;
  for (;;) {
    const pieces = await stream.next();
    if (pieces === null) break;
    for (const piece of pieces) {
      const data =
        piece.kind === 'audio'
          ? piece.data.slice()
          : piece.kind === 'silence'
            ? new Float32Array(piece.frames)
            : new Float32Array(0);
      chunks.push(data);
      total += data.length;
    }
  }
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function openStream(startSec: number, endSec?: number) {
  const blob = await fixtureBlob('speech.wav');
  const probe = await probeMedia(blob);
  if (!probe.ok) throw new Error('probe failed');
  const trackId = probe.info.defaultAudioTrackId;
  if (trackId === null) throw new Error('no audio track');
  const input = openInput(blob);
  const stream = await AudioDecodeStream.open(input, trackId, {
    startSec,
    ...(endSec !== undefined ? { endSec } : {}),
  });
  return { input, stream };
}

describe('AudioDecodeStream (real WAV decoding)', () => {
  const reference = readPcm16Wav(fixturePath('speech.wav'));

  it('decodes the complete track sample-for-sample', async () => {
    const { input, stream } = await openStream(0);
    try {
      const decoded = await decodeAll(stream);
      expect(stream.sampleRate).toBe(16000);
      expect(decoded.length).toBe(reference.samples.length);
      let maxError = 0;
      for (let i = 0; i < decoded.length; i++) {
        maxError = Math.max(maxError, Math.abs((decoded[i] ?? 0) - (reference.samples[i] ?? 0)));
      }
      expect(maxError).toBeLessThan(1e-4);
      expect(stream.positionSec).toBeCloseTo(11, 3);
      expect(stream.discontinuities).toEqual([]);
    } finally {
      stream.close();
      input.dispose();
    }
  });

  it('starts exactly at a requested media time (checkpoint resume)', async () => {
    const { input, stream } = await openStream(5);
    try {
      const decoded = await decodeAll(stream);
      const offset = 5 * 16000;
      expect(decoded.length).toBe(reference.samples.length - offset);
      for (const i of [0, 1, 500, 12345]) {
        expect(decoded[i]).toBeCloseTo(reference.samples[offset + i] ?? Number.NaN, 4);
      }
    } finally {
      stream.close();
      input.dispose();
    }
  });

  it('can decode a bounded range for retrying part of a recording', async () => {
    const { input, stream } = await openStream(2, 4);
    try {
      const decoded = await decodeAll(stream);
      // The sink yields whole codec frames, so the end may extend slightly past 4 s.
      expect(decoded.length).toBeGreaterThanOrEqual(2 * 16000);
      expect(decoded.length).toBeLessThan(2 * 16000 + 4096);
      expect(decoded[0]).toBeCloseTo(reference.samples[2 * 16000] ?? Number.NaN, 4);
    } finally {
      stream.close();
      input.dispose();
    }
  });
});
