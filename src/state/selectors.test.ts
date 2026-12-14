import { describe, expect, it } from 'vitest';
import { createRemoteSource, type ImportStatus } from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { MediaInfo } from '../lib/media/types';
import { createJobState, type JobStatus } from './job';
import {
  awaitingInspection,
  awaitingMedia,
  canRetryImport,
  isImporting,
  needsImport,
  nextJob,
} from './selectors';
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

/** An item from a link, its import at the given stage. */
function remote(id: string, importStatus: ImportStatus, extra: Partial<QueueItem> = {}) {
  const check = checkMediaUrl(`https://example.com/${id}.mp4`, {
    allowPrivateNetwork: false,
    pageProtocol: 'https:',
  });
  if (!check.ok) throw new Error('invalid link');
  const source = createRemoteSource(check.descriptor, false);
  const done = importStatus === 'ready' || importStatus === 'validating';
  return item(id, 'waiting', {
    file: done ? new File(['x'], `${id}.mp4`) : null,
    probe: importStatus === 'ready' ? { status: 'ready', info: info() } : { status: 'pending' },
    source: { ...source, import: { ...source.import, status: importStatus } },
    ...extra,
  });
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

  it('is true while media from a link is being downloaded or checked', () => {
    for (const status of ['queued', 'connecting', 'downloading', 'validating'] as const) {
      expect(awaitingInspection([remote('a', status)])).toBe(true);
    }
    for (const status of ['ready', 'failed', 'cancelled', 'interrupted'] as const) {
      expect(awaitingInspection([remote('a', status)])).toBe(false);
    }
    // A cancelled job no longer waits for its download.
    expect(awaitingInspection([remote('a', 'downloading', { job: createJobState() })])).toBe(true);
    expect(
      awaitingInspection([
        remote('a', 'downloading', { job: { ...createJobState(), status: 'cancelled' } }),
      ]),
    ).toBe(false);
  });

  it('ignores files that are not waiting or have no file to inspect', () => {
    expect(awaitingInspection([item('a', 'completed'), item('b')])).toBe(false);
    expect(awaitingInspection([item('a', 'cancelled', { probe: { status: 'pending' } })])).toBe(
      false,
    );
  });
});

describe('imports', () => {
  it('tells an import in progress from one that has to be imported again', () => {
    expect(isImporting(remote('a', 'downloading'))).toBe(true);
    expect(isImporting(remote('a', 'ready'))).toBe(false);
    expect(isImporting(item('a'))).toBe(false);

    expect(needsImport(remote('a', 'failed'))).toBe(true);
    expect(needsImport(remote('a', 'interrupted'))).toBe(true);
    // Imported, or its stored copy released after the transcript was finished.
    expect(needsImport(remote('a', 'ready'))).toBe(false);
    expect(needsImport(remote('a', 'ready', { file: null }))).toBe(true);
    expect(needsImport(remote('a', 'downloading'))).toBe(false);
    // A finished transcript needs no media.
    expect(
      needsImport(
        remote('a', 'ready', { file: null, job: { ...createJobState(), status: 'completed' } }),
      ),
    ).toBe(false);
    // Local files are never imported.
    expect(needsImport(item('a', 'waiting', { file: null }))).toBe(false);
  });

  it('has no transcript to show for a link whose media never arrived', () => {
    const failed = remote('a', 'failed', { job: { ...createJobState(), status: 'failed' } });
    expect(awaitingMedia(failed)).toBe(true);
    expect(awaitingMedia(remote('a', 'cancelled'))).toBe(true);
    // A transcript started before a reload is still shown while its media is missing.
    const started = {
      ...createJobState(),
      status: 'interrupted' as const,
      segments: [{ id: 's1', start: 0, end: 2, text: 'Hello.' }],
    };
    expect(awaitingMedia(remote('a', 'interrupted', { job: started }))).toBe(false);
    expect(awaitingMedia(remote('a', 'ready'))).toBe(false);
    expect(awaitingMedia(remote('a', 'downloading'))).toBe(false);
    expect(awaitingMedia(item('a', 'failed'))).toBe(false);
  });

  it('retries an import only from a link that was kept', () => {
    const failed = remote('a', 'failed');
    expect(canRetryImport(failed)).toBe(true);
    // A signed link is not saved, so after a reload it has to be pasted again.
    expect(canRetryImport({ ...failed, source: { ...failed.source!, url: null } })).toBe(false);
    expect(canRetryImport(remote('a', 'downloading'))).toBe(false);
  });

  it('never starts a link whose media has not arrived', () => {
    expect(nextJob([remote('a', 'downloading'), remote('b', 'ready')])?.id).toBe('b');
    expect(nextJob([remote('a', 'validating')])).toBeNull();
  });
});
