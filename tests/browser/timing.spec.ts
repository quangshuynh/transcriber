import { expect, test } from '@playwright/test';

/*
 * Decodes every container and codec the app supports with the browser's own decoders (WebCodecs
 * through Mediabunny, as the app does), runs it through the app's extraction pipeline, and checks
 * that the speech lands at the same media time as in the uncompressed WAV original. Node has no
 * WebCodecs, so this runs in the browser against the dev server, which serves the source modules
 * and the fixtures.
 */

interface Measurement {
  offsetMs: number;
  lengthDiffMs: number;
}

test('places speech at the same time in every container and codec', async ({ page }) => {
  await page.goto('./');
  const results = await page.evaluate(async () => {
    const extractionModule = '/transcriber/src/lib/audio/extraction.ts';
    const probeModule = '/transcriber/src/lib/media/probe.ts';
    const { ExtractionSession } = await import(/* @vite-ignore */ extractionModule);
    const { probeMedia } = await import(/* @vite-ignore */ probeModule);
    const RATE = 16000;

    async function decodeAll(name: string): Promise<Float32Array> {
      const blob = await fetch(`/transcriber/tests/fixtures/media/${name}`).then((response) =>
        response.blob(),
      );
      const probe = await probeMedia(blob);
      if (!probe.ok) throw new Error(`${name}: ${probe.problem.message}`);
      const session = await ExtractionSession.open(blob, probe.info.defaultAudioTrackId, {
        startSec: 0,
      });
      const chunks: Float32Array[] = [];
      let start = 0;
      try {
        for (;;) {
          const read = await session.read(start, 30 * RATE);
          chunks.push(read.pcm.slice());
          start += read.pcm.length;
          if (read.eof || read.pcm.length === 0) break;
        }
      } finally {
        session.close();
      }
      const out = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out;
    }

    // Shift (in seconds) that best aligns the first seconds of speech with the reference.
    function alignment(reference: Float32Array, signal: Float32Array): number {
      const span = 4 * RATE;
      const maxShift = Math.round(0.15 * RATE);
      let best = 0;
      let bestScore = -Infinity;
      for (let shift = -maxShift; shift <= maxShift; shift++) {
        let dot = 0;
        let energy = 0;
        for (let i = maxShift; i < span; i += 2) {
          const b = signal[i + shift] ?? 0;
          dot += (reference[i] ?? 0) * b;
          energy += b * b;
        }
        const score = dot / Math.sqrt(energy || 1);
        if (score > bestScore) {
          bestScore = score;
          best = shift;
        }
      }
      return best / RATE;
    }

    const reference = await decodeAll('speech.wav');
    const names = [
      'speech.flac',
      'speech.mp4',
      'speech.mov',
      'speech.m4v',
      'speech.m4a',
      'speech.mkv',
      'speech.webm',
      'speech.ogg',
      'speech.mp3',
      'speech.aac',
    ];
    const out: Record<string, { offsetMs: number; lengthDiffMs: number }> = {};
    for (const name of names) {
      const signal = await decodeAll(name);
      out[name] = {
        offsetMs: alignment(reference, signal) * 1000,
        lengthDiffMs: ((signal.length - reference.length) / RATE) * 1000,
      };
    }
    return out;
  });

  const measured = results as Record<string, Measurement>;
  console.log(
    Object.entries(measured)
      .map(
        ([name, m]) =>
          `${name}: offset ${m.offsetMs.toFixed(2)} ms, length ${m.lengthDiffMs.toFixed(1)} ms`,
      )
      .join('\n'),
  );
  for (const [name, { offsetMs, lengthDiffMs }] of Object.entries(measured)) {
    // Raw ADTS AAC cannot record the encoder's start-up delay (1024 samples, 23 ms at 44.1 kHz),
    // so decoders keep it; every other format records it and it is removed.
    const limitMs = name === 'speech.aac' ? 30 : 2;
    expect(Math.abs(offsetMs), `${name} speech offset`).toBeLessThanOrEqual(limitMs);
    expect(Math.abs(lengthDiffMs), `${name} length difference`).toBeLessThan(50);
  }
});
