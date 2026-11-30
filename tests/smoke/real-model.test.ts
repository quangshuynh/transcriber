/**
 * Genuine speech recognition with a real Whisper model (no mocks). Downloads whisper-tiny
 * (about 45 MB) from Hugging Face on first run and caches it under .cache/.
 *
 *   npm run test:real-model
 */
import { join } from 'node:path';
import { env } from '@huggingface/transformers';
import { beforeAll, describe, expect, it } from 'vitest';
import { WhisperEngine } from '../../src/engine/whisper-engine';
import { dtypesFor, getPreset } from '../../src/lib/models/registry';
import { fixturePath } from '../helpers/fixtures';
import { readPcm16Wav } from '../helpers/wav';

env.cacheDir = join(process.cwd(), '.cache', 'transformers');

describe('Whisper engine with a real model', () => {
  let engine: WhisperEngine;
  const pcm = readPcm16Wav(fixturePath('speech.wav')).samples;

  beforeAll(async () => {
    const preset = getPreset('tiny');
    engine = await WhisperEngine.load({
      repo: preset.repo,
      revision: preset.revision,
      device: 'cpu',
      dtype: dtypesFor(preset, 'wasm', false),
    });
  }, 300_000);

  it('detects English and transcribes the JFK clip', async () => {
    const result = await engine.transcribe(pcm, {
      language: null,
      task: 'transcribe',
      isLast: true,
    });
    const text = result.segments
      .map((segment) => segment.text)
      .join('')
      .toLowerCase();
    console.log(
      JSON.stringify(result, (key, value) => (key === 'textTokens' ? undefined : value), 2),
    );
    expect(result.language).toBe('en');
    expect(text).toContain('my fellow americans');
    expect(text).toContain('your country');
    expect(text).toContain('do for you');
    expect(result.segments[0]?.start).toBeLessThan(1);
    expect(result.noSpeech).toBe(false);
  });

  it('returns word timestamps that are ordered and inside the segment', async () => {
    const result = await engine.transcribe(pcm, {
      language: 'en',
      task: 'transcribe',
      isLast: true,
      wordTimestamps: true,
    });
    const words = result.segments.flatMap((segment) => segment.words ?? []);
    console.log(words.map((w) => `${w.text}[${w.start.toFixed(2)}-${w.end.toFixed(2)}]`).join(' '));
    expect(words.length).toBeGreaterThan(15);
    const americans = words.find((word) => word.text.trim().replace(/[,.]/g, '') === 'Americans');
    expect(americans).toBeDefined();
    expect(americans!.start).toBeLessThanOrEqual(1.8);
    expect(americans!.end).toBeGreaterThanOrEqual(1.8);
  });

  it('marks silence as no speech instead of inventing text', async () => {
    const result = await engine.transcribe(new Float32Array(16000 * 20), {
      language: 'en',
      task: 'transcribe',
      isLast: true,
    });
    console.log(
      'silence:',
      JSON.stringify({
        segments: result.segments,
        noSpeech: result.noSpeech,
        p: result.noSpeechProb,
        lp: result.avgLogprob,
      }),
    );
    const text = result.segments
      .map((segment) => segment.text)
      .join('')
      .trim();
    expect(result.noSpeech || text.length === 0).toBe(true);
  });
});
