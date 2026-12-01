import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { WindowRunner, type RunnerConfig } from '../../src/lib/jobs/runner';
import type { MediaInfo } from '../../src/lib/media/types';
import { openTranscriberDb, type Db } from '../../src/lib/storage/db';
import {
  loadJob,
  loadSegments,
  markInterruptedJobs,
  saveJob,
  saveWindow,
} from '../../src/lib/storage/jobs-repo';
import { recordToItem } from '../../src/services/persistence';
import { fakeEngine, openRealExtraction, toneSchedule } from '../helpers/pipeline';
import { makeWavBlob } from '../helpers/wav';

// Sound every 10 s, so each 30 s window produces several segments.
const PARTS: [number, boolean][] = [];
for (let i = 0; i < 12; i++) PARTS.push([3, true], [7, false]);
const recording = () => {
  const mono = toneSchedule(PARTS, 22050);
  return makeWavBlob([mono], 22050);
};

const CONFIG: RunnerConfig = {
  durationSec: 120,
  startSec: 0,
  language: null,
  detectLanguagePerWindow: false,
  task: 'transcribe',
  promptTokens: [],
  conditionOnPreviousText: true,
  wordTimestamps: false,
};

async function freshDb(name: string): Promise<Db> {
  const db = await openTranscriberDb(name);
  await saveJob(db, {
    id: 'job',
    schemaVersion: 1,
    file: { name: 'r.wav', size: 1, lastModified: 1, type: 'audio/wav', fingerprint: null },
    media: { durationSec: 120, hasVideo: false } as unknown as MediaInfo,
    trackId: 1,
    settings: { modelId: 'tiny', language: 'auto', task: 'transcribe', wordTimestamps: false },
    status: 'running',
    processedSec: 0,
    totalSec: 120,
    contextTokens: [],
    detectedLanguage: null,
    gaps: [],
    silentRanges: [],
    windowsDone: 0,
    activeMs: 0,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  });
  return db;
}

/** Runs a job while saving checkpoints; optionally "crashes" after a number of windows. */
async function runPersisted(db: Db, startSec: number, crashAfter?: number) {
  const job = await loadJob(db, 'job');
  const previous = await loadSegments(db, 'job');
  const extraction = await openRealExtraction(recording(), startSec);
  const engine = fakeEngine(extraction.lastStart);
  let windows = 0;
  const runner = new WindowRunner(
    extraction,
    engine,
    {
      ...CONFIG,
      startSec,
      contextTokens: job?.contextTokens ?? [],
      detectedLanguage: job?.detectedLanguage ?? null,
      previousSegments: previous.slice(-3),
    },
    {
      onWindow: async (report) => {
        await saveWindow(db, 'job', report.segments, {
          processedSec: report.processedSec,
          contextTokens: report.contextTokens,
          detectedLanguage: report.language,
        });
        if (!report.skippedSilence) windows += 1;
        // Simulate the tab being closed: stop without recording a final status.
        if (crashAfter !== undefined && windows >= crashAfter) runner.pause();
      },
    },
  );
  const outcome = await runner.run();
  extraction.close();
  return outcome;
}

describe('crash recovery', () => {
  it('resumes from the stored checkpoint without losing or duplicating segments', async () => {
    const reference = await freshDb('reference');
    await runPersisted(reference, 0);
    const expected = (await loadSegments(reference, 'job')).map((segment) => [
      segment.start,
      segment.text,
    ]);
    expect(expected.length).toBeGreaterThanOrEqual(10);

    const db = await freshDb('crashing');
    await runPersisted(db, 0, 2);
    const stored = await loadJob(db, 'job');
    expect(stored?.status).toBe('running');
    expect(stored?.processedSec).toBeGreaterThan(0);
    expect(stored?.processedSec).toBeLessThan(120);

    // Next page load: the job is found, marked interrupted, and shown with its saved text.
    const [interrupted] = await markInterruptedJobs(db);
    expect(interrupted?.id).toBe('job');
    const item = recordToItem(interrupted!, await loadSegments(db, 'job'), true);
    expect(item.job.status).toBe('interrupted');
    expect(item.file).toBeNull();
    expect(item.job.segments.length).toBeGreaterThan(0);
    expect(item.job.progress.processedSec).toBe(stored?.processedSec);

    // Resume from the checkpoint with a new extraction session.
    const outcome = await runPersisted(db, item.job.progress.processedSec);
    expect(outcome.status).toBe('completed');
    const recovered = (await loadSegments(db, 'job')).map((segment) => [
      segment.start,
      segment.text,
    ]);
    expect(recovered).toEqual(expected);
  });

  it('remembers which device a saved job ran on', async () => {
    const db = await freshDb('device');
    const record = await loadJob(db, 'job');
    // Records saved by earlier versions have no device.
    expect(recordToItem(record!, [], false).job.device).toBeNull();
    expect(recordToItem({ ...record!, device: 'webgpu' }, [], false).job.device).toBe('webgpu');
  });
});
