import { describe, expect, it } from 'vitest';
import type { MediaInfo } from '../lib/media/types';
import { createJobState, type JobStatus } from './job';
import { awaitingInspection, nextJob } from './selectors';
import type { QueueItem } from './types';

function info(overrides: Partial<MediaInfo> = {}): MediaInfo {
  return {
    container: 'mp4',
    containerName: 'MP4',
    mimeType: 'video/mp4',
    durationSec: 60,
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
        durationSec: 60,
      },
    ],
    defaultAudioTrackId: 1,
    encrypted: false,
    truncatedAtSec: null,
    ...overrides,
  };
}

function item(id: string, status: JobStatus = 'waiting', extra: Partial<QueueItem> = {}) {
  const value: QueueItem = {
    id,
    file: new File(['x'], `${id}.mp4`),
    name: `${id}.mp4`,
    size: 1,
    lastModified: 1,
    mimeType: 'video/mp4',
    kind: 'video',
    addedAt: 0,
    probe: { status: 'ready', info: info() },
    selectedTrackId: 1,
    job: { ...createJobState(60), status },
    ...extra,
  };
  return value;
}

describe('nextJob', () => {
  it('starts waiting files in the order they were added', () => {
    expect(nextJob([item('a', 'completed'), item('b'), item('c')])?.id).toBe('b');
  });

  it('skips files that are still being inspected or cannot be transcribed', () => {
    const checking = item('a', 'waiting', { probe: { status: 'pending' } });
    const silent = item('b', 'waiting', {
      probe: { status: 'ready', info: info({ audioTracks: [], defaultAudioTrackId: null }) },
    });
    const unreadable = item('c', 'waiting', {
      probe: {
        status: 'failed',
        problem: { code: 'corrupted', severity: 'error', message: 'damaged' },
      },
    });
    expect(nextJob([checking, silent, unreadable, item('d')])?.id).toBe('d');
  });

  it('skips restored files until the original is selected again', () => {
    expect(nextJob([item('a', 'waiting', { file: null }), item('b')])?.id).toBe('b');
  });

  it('continues a paused or interrupted file before starting a waiting one', () => {
    expect(nextJob([item('a'), item('b', 'paused')])?.id).toBe('b');
    expect(nextJob([item('a'), item('b', 'interrupted')])?.id).toBe('b');
    // Without its file an interrupted job cannot continue, and must not hold up the others.
    expect(nextJob([item('a'), item('b', 'interrupted', { file: null })])?.id).toBe('a');
  });

  it('never picks a job that is finished or already running', () => {
    const statuses: JobStatus[] = [
      'completed',
      'incomplete',
      'failed',
      'cancelled',
      'transcribing',
      'finalizing',
    ];
    expect(nextJob(statuses.map((status, index) => item(String(index), status)))).toBeNull();
  });
});

describe('awaitingInspection', () => {
  it('is true while a waiting file is still being inspected', () => {
    expect(awaitingInspection([item('a', 'waiting', { probe: { status: 'pending' } })])).toBe(true);
  });

  it('ignores files that are not waiting or have no file to inspect', () => {
    expect(awaitingInspection([item('a', 'completed'), item('b')])).toBe(false);
    expect(awaitingInspection([item('a', 'cancelled', { probe: { status: 'pending' } })])).toBe(
      false,
    );
  });
});
