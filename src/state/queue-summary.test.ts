import { describe, expect, it } from 'vitest';
import { createRemoteSource, type ImportStatus } from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { MediaInfo } from '../lib/media/types';
import { createJobState, type JobStatus } from './job';
import { INITIAL_QUEUE_STATE, type QueueState } from './queue';
import { jobPercent, summarizeImports, summarizeQueue } from './queue-summary';
import type { QueueItem } from './types';

function info(durationSec: number | null): MediaInfo {
  return {
    container: 'mp4',
    containerName: 'MP4',
    mimeType: 'video/mp4',
    durationSec,
    hasVideo: true,
    videoCodec: 'avc',
    audioTracks: [
      {
        id: 1,
        number: 1,
        codec: 'aac',
        internalCodec: 'mp4a',
        channels: 2,
        sampleRate: 48000,
        language: null,
        name: null,
        isDefault: true,
        decodable: true,
        durationSec,
      },
    ],
    defaultAudioTrackId: 1,
    encrypted: false,
    truncatedAtSec: null,
  };
}

/** A file of the given length (seconds), with `processedSec` of it done. */
function file(
  id: string,
  status: JobStatus,
  durationSec: number | null,
  processedSec = status === 'completed' ? (durationSec ?? 0) : 0,
): QueueItem {
  const base = createJobState(durationSec);
  return {
    id,
    file: new File(['x'], `${id}.mp4`),
    name: `${id}.mp4`,
    size: 1,
    lastModified: 1,
    mimeType: 'video/mp4',
    kind: 'video',
    addedAt: 0,
    probe: { status: 'ready', info: info(durationSec) },
    selectedTrackId: 1,
    job: { ...base, status, progress: { ...base.progress, processedSec } },
  };
}

const running: QueueState = { ...INITIAL_QUEUE_STATE, status: 'running' };

describe('queue summary', () => {
  it('weights overall progress by recording length, not by file count', () => {
    const items = [
      file('hour', 'completed', 3600),
      file('half-hour', 'transcribing', 1800, 900),
      file('ten-minutes', 'waiting', 600),
    ];
    const summary = summarizeQueue(items, running, 0);
    // (3600 + 900 + 0) / (3600 + 1800 + 600); counting files would give one half.
    expect(summary.fraction).toBe(0.75);
    expect(summary.durationSec).toBe(6000);
    expect(summary.doneSec).toBe(4500);
  });

  it('reaches 100% only once every file is completed', () => {
    const finalizing = file('b', 'finalizing', 60, 60);
    expect(summarizeQueue([file('a', 'completed', 60), finalizing], running, 0).fraction).toBe(
      (60 + 0.99 * 60) / 120,
    );
    expect(jobPercent(finalizing.job)).toBe(99);
    expect(
      summarizeQueue([file('a', 'completed', 60), file('b', 'completed', 60)], running, 0).fraction,
    ).toBe(1);
  });

  it('counts each file once, by what is left to do with it', () => {
    const checking = {
      ...file('checking', 'waiting', null),
      probe: { status: 'pending' as const },
    };
    const unreadable = {
      ...file('unreadable', 'waiting', null),
      probe: {
        status: 'failed' as const,
        problem: { code: 'corrupted' as const, severity: 'error' as const, message: 'damaged' },
      },
    };
    const items = [
      file('completed', 'completed', 60),
      file('transcribing', 'transcribing', 60, 30),
      file('waiting', 'waiting', 60),
      file('paused', 'paused', 60, 30),
      file('interrupted', 'interrupted', 60, 30),
      file('failed', 'failed', 60, 10),
      file('incomplete', 'incomplete', 60, 60),
      file('cancelled', 'cancelled', 60, 20),
      checking,
      unreadable,
    ];
    expect(summarizeQueue(items, running, 0)).toMatchObject({
      total: 10,
      completed: 1,
      remaining: 5,
      failed: 1,
      incomplete: 1,
      cancelled: 1,
      unreadable: 1,
      checking: 1,
      // Files that cannot be transcribed, or are still being checked, add no length.
      durationSec: 480,
    });
  });

  it('counts media from links by its import until it has arrived', () => {
    const check = checkMediaUrl('https://example.com/a.mp4', {
      allowPrivateNetwork: false,
      pageProtocol: 'https:',
    });
    if (!check.ok) throw new Error('invalid link');
    const remote = (id: string, status: JobStatus, importStatus: ImportStatus): QueueItem => {
      const source = createRemoteSource(check.descriptor, false);
      return {
        ...file(id, status, null),
        file: null,
        probe: { status: 'pending' },
        source: { ...source, import: { ...source.import, status: importStatus } },
      };
    };
    const summary = summarizeQueue(
      [
        remote('downloading', 'waiting', 'downloading'),
        remote('queued', 'waiting', 'queued'),
        remote('failed', 'failed', 'failed'),
        remote('cancelled', 'cancelled', 'cancelled'),
        file('local', 'waiting', 60),
      ],
      running,
      0,
    );
    expect(summary).toMatchObject({
      total: 5,
      importing: 2,
      checking: 0,
      remaining: 3,
      failed: 1,
      cancelled: 1,
      durationSec: 60,
    });
  });

  it('leaves files of unknown length out of the weighting', () => {
    const items = [file('known', 'completed', 100), file('unknown', 'transcribing', null)];
    expect(summarizeQueue(items, running, 0).fraction).toBe(1);
  });

  it('estimates the time left from the speed measured in this run', () => {
    const items = [file('a', 'completed', 300), file('b', 'transcribing', 600, 100)];
    // 120 s of recordings were processed in 30 s: four times real time.
    const measured = {
      ...running,
      measuredSec: 120,
      measuredMs: 30_000,
      measuredWindows: 4,
    };
    expect(summarizeQueue(items, measured, 0).etaSec).toBe(125);
    // Too little measured so far for an honest estimate.
    expect(summarizeQueue(items, { ...measured, measuredWindows: 1 }, 0).etaSec).toBeNull();
    // A paused queue is not getting any closer to the end.
    expect(summarizeQueue(items, { ...measured, status: 'paused' }, 0).etaSec).toBeNull();
  });

  it('only counts the current file as left when the queue stops after it', () => {
    const items = [file('a', 'transcribing', 600, 200), file('b', 'waiting', 600)];
    const stopping = {
      ...running,
      status: 'stopping' as const,
      measuredSec: 100,
      measuredMs: 50_000,
      measuredWindows: 4,
    };
    // 400 s left in the current file at 2x real time.
    expect(summarizeQueue(items, stopping, 0).etaSec).toBe(200);
  });

  it('measures elapsed time while the queue runs, without its pauses', () => {
    const queue = { ...running, activeMs: 60_000, runningSince: 1_000 };
    expect(summarizeQueue([], queue, 6_000).elapsedMs).toBe(65_000);
    expect(summarizeQueue([], { ...queue, runningSince: null }, 6_000).elapsedMs).toBe(60_000);
  });
});

describe('job percent', () => {
  it('is 100 only for a completed file', () => {
    expect(jobPercent(file('a', 'completed', 60).job)).toBe(100);
    expect(jobPercent(file('a', 'transcribing', 60, 59.9).job)).toBe(99);
    expect(jobPercent(file('a', 'transcribing', 60, 30).job)).toBe(50);
    expect(jobPercent(file('a', 'waiting', null).job)).toBeNull();
  });
});

describe('summarizeImports', () => {
  const check = checkMediaUrl('https://example.com/a.mp4', {
    allowPrivateNetwork: false,
    pageProtocol: 'https:',
  });
  if (!check.ok) throw new Error('invalid link');
  const remote = (status: ImportStatus, receivedBytes = 0, totalBytes: number | null = null) => {
    const source = createRemoteSource(check.descriptor, false);
    const arrived = status === 'ready';
    return {
      ...file(status, 'waiting', null),
      file: arrived ? new File(['x'], 'a.mp4') : null,
      source: { ...source, import: { ...source.import, status, receivedBytes, totalBytes } },
    };
  };

  it('adds up the downloads in progress', () => {
    expect(
      summarizeImports([
        remote('downloading', 10, 100),
        remote('validating', 50, 50),
        remote('queued'),
        remote('ready', 70, 70),
        remote('failed'),
        remote('interrupted', 30, 90),
        remote('cancelled'),
        file('local', 'waiting', 60),
      ]),
    ).toEqual({
      total: 7,
      queued: 1,
      active: 2,
      imported: 1,
      failed: 2,
      retryable: 2,
      stopped: 1,
      cancelled: 1,
      receivedBytes: 60,
      totalBytes: 150,
    });
  });

  it('has no total while a download in progress has not announced its size', () => {
    expect(
      summarizeImports([remote('downloading', 10, 100), remote('downloading', 5)]),
    ).toMatchObject({ active: 2, receivedBytes: 15, totalBytes: null });
    expect(summarizeImports([remote('connecting')]).totalBytes).toBeNull();
    expect(summarizeImports([remote('ready', 70, 70)]).totalBytes).toBeNull();
  });
});
