// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { companionRequired } from '../lib/companion/errors';
import { describeImportError } from '../lib/import/errors';
import { createRemoteSource, type CompanionProgress, type ImportState } from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { MediaInfo } from '../lib/media/types';
import { createJobState, type JobState, type JobStatus } from '../state/job';
import { INITIAL_QUEUE_STATE, type QueueState } from '../state/queue';
import type { QueueItem } from '../state/types';
import type * as Bytes from '../lib/format/bytes';
import { QueuePanel, type QueueActions, type QueueCompanion } from './QueuePanel';

/** Every row shows its file's size once per render: counting the calls counts row renders. */
const sizes = vi.hoisted(() => ({ formatted: 0 }));
vi.mock('../lib/format/bytes', async (importOriginal) => {
  const actual = await importOriginal<typeof Bytes>();
  return {
    formatBytes: (bytes: number) => {
      sizes.formatted += 1;
      return actual.formatBytes(bytes);
    },
  };
});

function info(durationSec: number): MediaInfo {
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

function file(
  name: string,
  status: JobStatus,
  durationSec: number,
  job: Partial<JobState> = {},
): QueueItem {
  const base = createJobState(durationSec);
  const processedSec = status === 'completed' ? durationSec : 0;
  return {
    id: name,
    file: new File(['x'], name),
    name,
    size: 1_234_000_000,
    lastModified: 1,
    mimeType: 'video/mp4',
    kind: 'video',
    addedAt: 0,
    probe: { status: 'ready', info: info(durationSec) },
    selectedTrackId: 1,
    job: {
      ...base,
      status,
      ...job,
      progress: { ...base.progress, processedSec, ...job.progress },
    },
  };
}

const segment = (text: string, start = 1) => ({ id: `s${start}`, start, end: start + 2, text });

const failure = (code: 'network' | 'not-found'): Partial<ImportState> => ({
  status: 'failed',
  error: describeImportError(code),
});

/** The real URL class: the tests below replace the global one to capture downloads. */
const RealURL = URL;

/** A queue item for media from a link, its import in the given state. */
function link(
  url: string,
  importState: Partial<ImportState>,
  status: JobStatus = 'waiting',
  extra: Partial<QueueItem> = {},
): QueueItem {
  const stubbed = globalThis.URL;
  globalThis.URL = RealURL;
  let check: ReturnType<typeof checkMediaUrl>;
  try {
    check = checkMediaUrl(url, { allowPrivateNetwork: false, pageProtocol: 'https:' });
  } finally {
    globalThis.URL = stubbed;
  }
  if (!check.ok) throw new Error('invalid link');
  const source = createRemoteSource(check.descriptor, false);
  const name = new RealURL(url).pathname.split('/').pop() ?? 'media';
  return {
    ...file(name, status, 60),
    file: null,
    size: 0,
    probe: { status: 'pending' },
    source: { ...source, import: { ...source.import, ...importState } },
    ...extra,
  };
}

function actions(): QueueActions {
  return {
    onStart: vi.fn(),
    onPause: vi.fn(),
    onResume: vi.fn(),
    onStopAfterCurrent: vi.fn(),
    onCancelQueue: vi.fn(),
    onRemoveCompleted: vi.fn(),
    onClear: vi.fn(),
    onView: vi.fn(),
    onRetry: vi.fn(),
    onSelectFile: vi.fn(),
    onRemove: vi.fn(),
    onSelectTrack: vi.fn(),
    onCancelImport: vi.fn(),
    onRetryImport: vi.fn(),
    onUseCompanion: vi.fn(),
    onReplaceLink: vi.fn(async () => true),
    onCancelImports: vi.fn(),
    onRetryImports: vi.fn(),
  };
}

function panel(
  items: QueueItem[],
  queue: Partial<QueueState> = {},
  handlers = actions(),
  companion: QueueCompanion = 'unsupported',
) {
  render(
    <QueuePanel
      items={items}
      queue={{ ...INITIAL_QUEUE_STATE, ...queue }}
      selectedItemId={null}
      companion={companion}
      actions={handlers}
    />,
  );
  return handlers;
}

const row = (name: string) =>
  screen.getAllByTestId('queue-row').find((element) => element.textContent?.includes(name))!;

/** What a row lists about its recording, such as "Length00:01:00". */
const facts = (name: string) =>
  [...row(name).querySelectorAll('.queue-row__facts > div')].map((fact) => fact.textContent);

/** Downloads, read back from the blobs the page hands to the browser. */
const downloads: { name: string; blob: Blob }[] = [];

beforeEach(() => {
  downloads.length = 0;
  let next = 0;
  const urls = new Map<string, Blob>();
  vi.stubGlobal(
    'URL',
    Object.assign(Object.create(URL), {
      createObjectURL: (blob: Blob) => {
        const url = `blob:test/${next++}`;
        urls.set(url, blob);
        return url;
      },
      revokeObjectURL: () => undefined,
    }),
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({ name: this.download, blob: urls.get(this.href)! });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('queue rows', () => {
  it('marks a completed file as completed and offers its transcript', () => {
    panel([file('done.mp4', 'completed', 3600, { segments: [segment(' Hello.')] })]);
    const done = row('done.mp4');
    expect(within(done).getByTestId('queue-status')).toHaveTextContent('Completed');
    expect(done.querySelector('[data-status-icon="completed"]')).not.toBeNull();
    expect(within(done).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    expect(done).toHaveTextContent('01:00:00 of 01:00:00');
    expect(
      within(done).getByRole('button', { name: 'Download Markdown transcript of done.mp4' }),
    ).toBeEnabled();
    expect(within(done).getByRole('button', { name: 'View transcript of done.mp4' })).toBeEnabled();
  });

  it('shows the size of a restored file whose original is not selected yet', () => {
    panel([{ ...file('restored.mp4', 'interrupted', 60), file: null }]);
    expect(row('restored.mp4')).toHaveTextContent('1.23 GB');
  });

  it('shows size and length, and nothing to view for a file that is waiting', () => {
    panel([file('next.mp4', 'waiting', 2880)]);
    const next = row('next.mp4');
    expect(next).toHaveTextContent('1.23 GB');
    expect(next).toHaveTextContent('00:48:00');
    expect(within(next).getByTestId('queue-status')).toHaveTextContent('Waiting');
    expect(within(next).queryByRole('button', { name: /transcript/ })).toBeNull();
    // Every file shows its progress, so the rows of a long queue line up.
    expect(within(next).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
    expect(within(next).getByTestId('queue-status')).toHaveTextContent('0%');
    expect(next).toHaveTextContent('00:00:00 of 00:48:00');
    expect(within(next).getByRole('button', { name: 'Remove next.mp4' })).toBeEnabled();
  });

  it('shows how far the file being transcribed is, and the time left once measured', () => {
    panel([
      file('now.mp4', 'transcribing', 2880, {
        segments: [segment(' Part one.')],
        progress: {
          ...createJobState(2880).progress,
          processedSec: 1210,
          windowsDone: 40,
          activeMs: 242_000,
        },
      }),
    ]);
    const now = row('now.mp4');
    expect(within(now).getByTestId('queue-status')).toHaveTextContent('Transcribing');
    expect(within(now).getByTestId('queue-status')).toHaveTextContent('42%');
    // 1210 s of recording in 242 s: five times real time, so 1670 s take 334 s.
    expect(now).toHaveTextContent('00:20:10 of 00:48:00, about 5 min 34 s left');
    expect(within(now).queryByRole('button', { name: /^Remove/ })).toBeDisabled();
  });

  it('never shows 100% before the transcript is finalized', () => {
    panel([file('saving.mp4', 'finalizing', 60, { progress: { processedSec: 60 } as never })]);
    const saving = row('saving.mp4');
    expect(within(saving).getByTestId('queue-status')).toHaveTextContent('Finalizing');
    expect(within(saving).getByTestId('queue-status')).toHaveTextContent('99%');
    expect(within(saving).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '99');
  });

  it('offers Retry for a failed file and explains what went wrong', async () => {
    const handlers = panel([
      file('broken.mp4', 'failed', 60, { error: 'The model could not be loaded.' }),
    ]);
    const broken = row('broken.mp4');
    expect(broken).toHaveTextContent('The model could not be loaded.');
    await userEvent.click(within(broken).getByRole('button', { name: 'Retry broken.mp4' }));
    expect(handlers.onRetry).toHaveBeenCalledWith('broken.mp4');
  });

  it('asks for the original file of a restored file that has none', async () => {
    const restored = { ...file('old.mp4', 'waiting', 60), file: null, recovered: true };
    const handlers = panel([restored]);
    expect(row('old.mp4')).toHaveTextContent('Select the original file again to transcribe it.');
    await userEvent.click(
      within(row('old.mp4')).getByRole('button', { name: 'Select file for old.mp4' }),
    );
    expect(handlers.onSelectFile).toHaveBeenCalledWith('old.mp4');
  });

  it('warns about a transcript that is not saved', () => {
    panel([
      file('unsaved.mp4', 'completed', 60, {
        saveError: 'This transcript is not saved in this browser. Download it to keep it.',
      }),
    ]);
    expect(row('unsaved.mp4')).toHaveTextContent('not saved in this browser');
  });
});

describe('rendering', () => {
  it('re-renders only the row of the file that changed', () => {
    const handlers = actions();
    const items = [
      file('a.mp4', 'completed', 60),
      file('b.mp4', 'transcribing', 60),
      file('c.mp4', 'waiting', 60),
    ];
    const view = (next: QueueItem[]) => (
      <QueuePanel
        items={next}
        queue={{ ...INITIAL_QUEUE_STATE, status: 'running' }}
        selectedItemId="a.mp4"
        companion="unsupported"
        actions={handlers}
      />
    );
    const { rerender } = render(view(items));
    const before = sizes.formatted;
    // The file being transcribed reports the words it is decoding, as it does several times a
    // second: only its row has anything new to show.
    const b = items[1]!;
    rerender(
      view([
        items[0]!,
        { ...b, job: { ...b.job, partial: { text: 'So', startSec: 0 } } },
        items[2]!,
      ]),
    );
    expect(sizes.formatted - before).toBe(1);
  });
});

describe('downloads', () => {
  it('downloads a completed transcript while another file is still being transcribed', async () => {
    panel(
      [
        file('first.mp4', 'completed', 60, { segments: [segment(' The first talk.')] }),
        file('second.mp4', 'transcribing', 60, { segments: [segment(' Still going.')] }),
      ],
      { status: 'running' },
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'Download Markdown transcript of first.mp4' }),
    );
    expect(downloads.map((download) => download.name)).toEqual(['first.md']);
    const markdown = await downloads[0]!.blob.text();
    expect(markdown).toContain('The first talk.');
    expect(markdown).not.toContain('Still going.');
    expect(markdown).not.toMatch(/partial/i);
  });

  it('downloads every completed transcript as one ZIP of Markdown files', async () => {
    panel([
      file('one.mp4', 'completed', 60, { segments: [segment(' First.')] }),
      file('two.mp4', 'completed', 60, { segments: [segment(' Second.')] }),
      file('three.mp4', 'failed', 60, { segments: [segment(' Third.')] }),
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Download 2 transcripts as ZIP' }));
    expect(downloads.map((download) => download.name)).toEqual(['transcripts.zip']);
    const entries = unzipSync(new Uint8Array(await downloads[0]!.blob.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual(['one.md', 'two.md']);
    expect(strFromU8(entries['one.md']!)).toContain('First.');
    expect(strFromU8(entries['two.md']!)).toContain('Second.');
  });
});

describe('queue summary', () => {
  it('counts the files and weights progress by recording length', () => {
    panel(
      [
        file('hour.mp4', 'completed', 3600),
        file('half.mp4', 'transcribing', 1800, {
          progress: { ...createJobState(1800).progress, processedSec: 900 },
        }),
        file('short.mp4', 'waiting', 600),
      ],
      { status: 'running', activeMs: 754_000 },
    );
    const summary = within(screen.getByTestId('queue-summary'));
    const fact = (term: string) => summary.getByText(term, { selector: 'dt' }).nextSibling;
    expect(fact('Files')).toHaveTextContent('3');
    expect(fact('Completed')).toHaveTextContent('1');
    expect(fact('Remaining')).toHaveTextContent('2');
    expect(fact('Failed')).toHaveTextContent('0');
    expect(fact('Recordings')).toHaveTextContent('1 h 40 min');
    expect(fact('Elapsed')).toHaveTextContent('12 min 34 s');
    expect(summary.getByRole('progressbar', { name: 'Queue progress' })).toHaveAttribute(
      'aria-valuenow',
      '75',
    );
    expect(fact('Progress')).toHaveTextContent('75%');
  });

  it('leaves out timing before the queue has run', () => {
    panel([file('a.mp4', 'waiting', 60)]);
    const summary = within(screen.getByTestId('queue-summary'));
    expect(summary.queryByText('Time left')).toBeNull();
    expect(summary.queryByText('Elapsed')).toBeNull();
    expect(summary.getByText('1 file waiting.')).toBeInTheDocument();
  });

  it('summarizes a finished run', () => {
    panel([file('a.mp4', 'completed', 60), file('b.mp4', 'failed', 60)], {
      lastRun: {
        finishedAt: 1,
        completed: 1,
        incomplete: 0,
        failed: 1,
        cancelled: 0,
        transcribedSec: 60,
        elapsedMs: 30_000,
      },
    });
    expect(screen.getByTestId('queue-finished')).toHaveTextContent(
      'Queue finished: 1 file completed, 1 failed, in 30 s.',
    );
  });
});

describe('queue controls', () => {
  it('pauses, stops after the current file, or cancels a running queue', async () => {
    const handlers = panel([file('a.mp4', 'transcribing', 60)], { status: 'running' });
    await userEvent.click(screen.getByRole('button', { name: 'Pause queue' }));
    await userEvent.click(screen.getByRole('button', { name: 'Stop after current file' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel queue' }));
    expect(handlers.onPause).toHaveBeenCalledOnce();
    expect(handlers.onStopAfterCurrent).toHaveBeenCalledOnce();
    expect(handlers.onCancelQueue).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Resume queue' })).toBeNull();
  });

  it('resumes a paused queue', async () => {
    const handlers = panel([file('a.mp4', 'paused', 60)], { status: 'paused' });
    await userEvent.click(screen.getByRole('button', { name: 'Resume queue' }));
    expect(handlers.onResume).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Pause queue' })).toBeNull();
  });

  it('removes completed files only when there are some', async () => {
    const handlers = panel([file('a.mp4', 'completed', 60), file('b.mp4', 'waiting', 60)]);
    await userEvent.click(screen.getByRole('button', { name: 'Remove completed' }));
    expect(handlers.onRemoveCompleted).toHaveBeenCalledOnce();
  });

  it('offers no run controls while the queue is idle', () => {
    panel([file('a.mp4', 'waiting', 60)]);
    expect(screen.queryByRole('button', { name: 'Pause queue' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel queue' })).toBeNull();
    // Nothing is completed yet, so there is nothing to download or remove.
    expect(screen.queryByRole('button', { name: 'Remove completed' })).toBeNull();
    expect(screen.queryByRole('button', { name: /as ZIP/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear queue' })).toBeEnabled();
  });
});

describe('rows for media from links', () => {
  it('shows a download in progress with the bytes received', () => {
    panel([
      link('https://cdn.example.com/talks/keynote.mp4?X-Amz-Signature=secret', {
        status: 'downloading',
        receivedBytes: 40_000_000,
        totalBytes: 100_000_000,
      }),
    ]);
    const keynote = row('keynote.mp4');
    expect(keynote).toHaveAttribute('data-import-status', 'downloading');
    expect(within(keynote).getByTestId('queue-status')).toHaveTextContent('Downloading');
    expect(keynote.querySelector('[data-status-icon="import-downloading"]')).not.toBeNull();
    const progress = within(keynote).getByRole('progressbar', { name: 'Download of keynote.mp4' });
    expect(progress).toHaveAttribute('aria-valuenow', '40');
    expect(keynote).toHaveTextContent('40 MB of 100 MB');
    // Where it came from, without the signature.
    expect(keynote).toHaveTextContent('Imported from https://cdn.example.com/talks/keynote.mp4');
    expect(keynote).not.toHaveTextContent('secret');
    // It can be removed while it downloads.
    expect(within(keynote).getByRole('button', { name: 'Remove keynote.mp4' })).toBeEnabled();
  });

  it('shows an unknown size as indeterminate progress', () => {
    panel([link('https://example.com/a.mp3', { status: 'downloading', receivedBytes: 5_000_000 })]);
    const progress = within(row('a.mp3')).getByRole('progressbar', { name: 'Download of a.mp3' });
    expect(progress).not.toHaveAttribute('aria-valuenow');
    expect(progress).toHaveAttribute('data-indeterminate', 'true');
    expect(row('a.mp3')).toHaveTextContent('5 MB downloaded');
    expect(row('a.mp3')).toHaveTextContent('SizeUnknown');
  });

  it('labels each stage of an import', () => {
    panel([
      link('https://example.com/1.mp4', { status: 'queued' }),
      link('https://example.com/2.mp4', { status: 'connecting' }),
      link('https://example.com/3.mp4', { status: 'validating' }),
    ]);
    expect(within(row('1.mp4')).getByTestId('queue-status')).toHaveTextContent('Waiting to import');
    expect(within(row('2.mp4')).getByTestId('queue-status')).toHaveTextContent('Connecting');
    expect(row('2.mp4')).toHaveTextContent('Connecting to example.com…');
    expect(within(row('3.mp4')).getByTestId('queue-status')).toHaveTextContent('Validating media');
  });

  it('explains a failed import with what to do about it', () => {
    const error = describeImportError('not-found', { status: 404 });
    panel([
      link('https://example.com/gone.mp4', { status: 'failed', error }, 'failed', {
        job: { ...createJobState(), status: 'failed', error: error.message },
      }),
    ]);
    const gone = row('gone.mp4');
    expect(within(gone).getByTestId('queue-status')).toHaveTextContent('Import failed');
    expect(gone.querySelector('[data-import-error="not-found"]')).not.toBeNull();
    expect(gone).toHaveTextContent(error.message);
    if (error.hint) expect(gone).toHaveTextContent(error.hint);
    // The message is shown once, not again as the job's error.
    expect(within(gone).getAllByText(error.message)).toHaveLength(1);
    expect(gone).not.toHaveTextContent('Select the original file');
  });

  it('waits to be transcribed once its media has arrived', () => {
    panel([
      link(
        'https://example.com/ready.mp4',
        { status: 'ready', receivedBytes: 1000, totalBytes: 1000 },
        'waiting',
        {
          file: new File(['x'], 'ready.mp4'),
          size: 1000,
          probe: { status: 'ready', info: info(60) },
        },
      ),
    ]);
    expect(within(row('ready.mp4')).getByTestId('queue-status')).toHaveTextContent(
      'Waiting to transcribe',
    );
  });

  it('cancels a download in progress', async () => {
    const handlers = panel([link('https://example.com/a.mp4', { status: 'downloading' })]);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel import of a.mp4' }));
    expect(handlers.onCancelImport).toHaveBeenCalledWith(row('a.mp4').dataset.itemId);
    // Transcription's own retry is not offered for a link that has not arrived.
    expect(within(row('a.mp4')).queryByRole('button', { name: /^Retry/ })).toBeNull();
  });

  it('retries a failed import, or resumes a download that kept what it received', async () => {
    const error = describeImportError('unavailable', { status: 503 });
    const interrupted = describeImportError('interrupted', {
      receivedBytes: 500_000,
      resumable: true,
    });
    const handlers = panel([
      link('https://example.com/a.mp4', { status: 'failed', error }, 'failed'),
      link(
        'https://example.com/b.mp4',
        { status: 'failed', error: interrupted, receivedBytes: 500_000, storage: 'opfs' },
        'failed',
      ),
      link('https://example.com/c.mp4', { status: 'cancelled' }, 'cancelled'),
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Retry import of a.mp4' }));
    expect(handlers.onRetryImport).toHaveBeenCalledWith(row('a.mp4').dataset.itemId);
    expect(screen.getByRole('button', { name: 'Resume download of b.mp4' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Retry import of c.mp4' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Retry a.mp4' })).toBeNull();
  });

  it.each<[Partial<CompanionProgress>, string, string, string | null]>([
    [{ stage: 'waiting' }, 'Waiting for companion', 'Waiting for the companion to start', null],
    [{ stage: 'checking' }, 'Retrieving details', 'looking at archive.org', null],
    [
      { stage: 'retrieving', receivedBytes: 3_000_000, totalBytes: 12_000_000 },
      'Retrieving audio',
      '3 MB of 12 MB',
      '25',
    ],
    [{ stage: 'retrieving', receivedBytes: 3_000_000 }, 'Retrieving audio', '3 MB retrieved', null],
    [
      { stage: 'preparing', preparedSeconds: 90, durationSeconds: 360 },
      'Preparing audio',
      '00:01:30 of 00:06:00 prepared',
      '25',
    ],
    [{ stage: 'preparing', preparedSeconds: 90 }, 'Preparing audio', '00:01:30 prepared', null],
    [{ stage: 'preparing' }, 'Preparing audio', 'preparing the audio', null],
  ])('says what the companion is doing: %j', (progress, label, text, percent) => {
    const companion: CompanionProgress = {
      stage: 'waiting',
      receivedBytes: 0,
      totalBytes: null,
      preparedSeconds: null,
      durationSeconds: null,
      ...progress,
    };
    panel([link('https://archive.org/details/hall', { status: 'retrieving', companion })]);
    const hall = row('hall');
    expect(within(hall).getByTestId('queue-status')).toHaveTextContent(label);
    const bar = within(hall).getByRole('progressbar', { name: 'Download of hall' });
    expect(bar).toHaveAttribute('aria-valuetext', expect.stringContaining(text));
    if (percent) expect(bar).toHaveAttribute('aria-valuenow', percent);
    else expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(within(hall).getByRole('button', { name: 'Cancel import of hall' })).toBeEnabled();
  });

  it('lists what is known of a recording while the companion retrieves it', () => {
    const progress: CompanionProgress = {
      stage: 'retrieving',
      receivedBytes: 3_000_000,
      totalBytes: 12_000_000,
      preparedSeconds: null,
      durationSeconds: 3_600,
    };
    panel([
      link('https://archive.org/details/connecting', { status: 'connecting' }),
      link('https://archive.org/details/known', { status: 'retrieving', companion: progress }),
      link('https://archive.org/details/unknown', {
        status: 'retrieving',
        companion: { ...progress, durationSeconds: null },
      }),
    ]);
    // How large the audio will be shows once it is ready: only then does the companion know.
    expect(facts('connecting')).toEqual([]);
    expect(facts('known')).toEqual(['Length01:00:00']);
    expect(facts('unknown')).toEqual([]);
  });

  it('shows which website a recording is from and who made it', () => {
    const hall = link('https://archive.org/details/hall', { status: 'ready' });
    const metadata = {
      filename: 'hall.mp3',
      contentType: 'audio/mpeg',
      totalBytes: 1,
      lastModified: null,
      finalDisplayUrl: null,
      container: 'mp3',
      details: {
        platform: 'Internet Archive',
        title: 'Town hall',
        creator: 'City of Example',
        webpageUrl: 'https://archive.org/details/hall',
        durationSeconds: 60,
        codec: 'mp3',
        preparation: 'original' as const,
      },
    };
    panel([
      { ...hall, source: { ...hall.source!, metadata } },
      link('https://example.com/direct.mp4', { status: 'ready' }),
    ]);
    expect(facts('hall')).toEqual(
      expect.arrayContaining(['WebsiteInternet Archive', 'CreatorCity of Example']),
    );
    expect(facts('direct.mp4').join()).not.toMatch(/Website|Creator/);
  });

  it('names the companion while the audio is transferred from it', () => {
    panel([
      link('https://archive.org/details/one', { status: 'connecting' }),
      link('https://archive.org/details/two', {
        status: 'downloading',
        receivedBytes: 6_000_000,
        totalBytes: 12_000_000,
      }),
    ]);
    expect(row('one')).toHaveTextContent('Connecting to the companion…');
    expect(row('two')).toHaveTextContent('Transferring audio');
    expect(row('two')).toHaveTextContent('6 MB of 12 MB');
  });

  it('offers to connect the companion instead of failing the same way again', async () => {
    const failed = link(
      'https://archive.org/details/hall',
      { status: 'failed', error: companionRequired('Internet Archive') },
      'failed',
    );
    const handlers = panel([failed], {}, actions(), 'disconnected');
    expect(within(row('hall')).queryByRole('button', { name: /^Retry import/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Connect companion to import hall' }));
    expect(handlers.onUseCompanion).toHaveBeenCalledExactlyOnceWith(failed.id);
  });

  it('retries as usual once the companion is connected', () => {
    const error = companionRequired('Internet Archive');
    panel(
      [link('https://archive.org/details/hall', { status: 'failed', error }, 'failed')],
      {},
      actions(),
      'connected',
    );
    expect(screen.getByRole('button', { name: 'Retry import of hall' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Connect companion/ })).toBeNull();
  });

  it.each<[QueueCompanion, boolean]>([
    ['connected', true],
    ['disconnected', true],
    ['unsupported', false],
  ])('offers the companion for links the browser cannot download: %s', async (state, offered) => {
    const items = [
      link('https://example.com/blocked.mp4', failure('network'), 'failed'),
      link('https://example.com/missing.mp4', failure('not-found'), 'failed'),
    ];
    const handlers = panel(items, {}, actions(), state);
    const button = screen.queryByRole('button', { name: 'Retry with companion: blocked.mp4' });
    expect(screen.queryByRole('button', { name: 'Retry with companion: missing.mp4' })).toBeNull();
    // Trying again without it stays possible.
    expect(screen.getByRole('button', { name: 'Retry import of blocked.mp4' })).toBeEnabled();
    if (offered) {
      await userEvent.click(button!);
      expect(handlers.onUseCompanion).toHaveBeenCalledExactlyOnceWith('blocked.mp4');
    } else {
      expect(button).toBeNull();
    }
  });

  it('imports from a replacement link once it has been checked', async () => {
    vi.unstubAllGlobals();
    const error = describeImportError('expired', { status: 403 });
    const handlers = panel([
      link(
        'https://example.com/old.mp4?X-Amz-Signature=abc',
        { status: 'failed', error },
        'failed',
      ),
    ]);
    const old = row('old.mp4');
    await userEvent.click(within(old).getByRole('button', { name: 'Replace link of old.mp4' }));
    const field = within(old).getByRole('textbox', { name: 'New link for this recording' });
    expect(field).toHaveFocus();

    await userEvent.type(field, 'https://www.youtube.com/watch?v=abc{Enter}');
    expect(within(old).getByRole('alert')).toHaveTextContent('This is a YouTube video page');
    expect(handlers.onReplaceLink).not.toHaveBeenCalled();

    await userEvent.clear(field);
    await userEvent.type(field, 'https://example.com/new.mp4?X-Amz-Signature=def{Enter}');
    expect(handlers.onReplaceLink).toHaveBeenCalledTimes(1);
    const [id, descriptor] = vi.mocked(handlers.onReplaceLink).mock.calls[0]!;
    expect(id).toBe(old.dataset.itemId);
    expect(descriptor).toMatchObject({
      url: 'https://example.com/new.mp4?X-Amz-Signature=def',
      displayUrl: 'https://example.com/new.mp4',
    });
    expect(within(old).queryByRole('textbox')).toBeNull();
  });

  it('explains a replacement link that another file already uses', async () => {
    vi.unstubAllGlobals();
    const handlers = actions();
    vi.mocked(handlers.onReplaceLink).mockResolvedValue(false);
    panel([link('https://example.com/a.mp4', { status: 'cancelled' }, 'cancelled')], {}, handlers);
    await userEvent.click(screen.getByRole('button', { name: 'Replace link of a.mp4' }));
    await userEvent.type(
      screen.getByRole('textbox', { name: 'New link for this recording' }),
      'https://example.com/b.mp4{Enter}',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('already used by another file');
  });

  it('closes the replacement form with Escape and returns to its button', async () => {
    panel([link('https://example.com/a.mp4', { status: 'cancelled' }, 'cancelled')]);
    await userEvent.click(screen.getByRole('button', { name: 'Replace link of a.mp4' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'New link for this recording' })).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Replace link of a.mp4' })).toHaveFocus(),
    );
  });

  it('keeps focus in the row when a download finishes under it', async () => {
    const downloading = link('https://example.com/a.mp4', { status: 'downloading' });
    const { rerender } = render(
      <QueuePanel
        items={[downloading]}
        queue={INITIAL_QUEUE_STATE}
        selectedItemId={null}
        companion="unsupported"
        actions={actions()}
      />,
    );
    screen.getByRole('button', { name: 'Cancel import of a.mp4' }).focus();
    rerender(
      <QueuePanel
        items={[
          {
            ...downloading,
            file: new File(['x'], 'a.mp4'),
            probe: { status: 'ready', info: info(60) },
            source: {
              ...downloading.source!,
              import: { ...downloading.source!.import, status: 'ready' },
            },
          },
        ]}
        queue={INITIAL_QUEUE_STATE}
        selectedItemId={null}
        companion="unsupported"
        actions={actions()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove a.mp4' })).toHaveFocus());
  });

  it('asks for a link that was not kept to be pasted again', () => {
    const item = link('https://example.com/a.mp4', { status: 'interrupted' }, 'interrupted');
    panel([{ ...item, source: { ...item.source!, url: null } }]);
    const a = row('a.mp4');
    expect(a).toHaveTextContent('Signed links are not saved in this browser.');
    expect(within(a).queryByRole('button', { name: /Retry import|Resume download/ })).toBeNull();
    expect(within(a).getByRole('button', { name: 'Paste link again for a.mp4' })).toBeEnabled();
  });

  it('offers no transcript to view for a link whose media never arrived', () => {
    panel([
      link('https://example.com/a.mp4', { status: 'failed' }, 'failed'),
      link('https://example.com/b.mp4', { status: 'cancelled' }, 'cancelled'),
    ]);
    expect(within(row('a.mp4')).queryByRole('button', { name: /View transcript/ })).toBeNull();
    expect(within(row('b.mp4')).queryByRole('button', { name: /View transcript/ })).toBeNull();
    expect(
      within(row('a.mp4')).getByRole('button', { name: 'Retry import of a.mp4' }),
    ).toBeEnabled();
  });

  it('says when a download is kept in memory instead of storage', () => {
    panel([
      link('https://example.com/a.mp4', {
        status: 'downloading',
        receivedBytes: 1000,
        totalBytes: 5000,
        storage: 'memory',
      }),
      link('https://example.com/b.mp4', {
        status: 'downloading',
        receivedBytes: 1000,
        totalBytes: 5000,
        storage: 'opfs',
      }),
    ]);
    expect(row('a.mp4')).toHaveTextContent(
      'Kept in memory, because this browser cannot save downloads to its storage.',
    );
    expect(row('a.mp4')).toHaveTextContent('Imports are limited to 1 GB');
    expect(row('b.mp4')).not.toHaveTextContent('Kept in memory');
  });

  it('offers nothing to import for a finished transcript whose media was released', () => {
    panel([
      link('https://example.com/done.mp4', { status: 'ready' }, 'completed', {
        probe: { status: 'ready', info: info(60) },
      }),
    ]);
    const done = row('done.mp4');
    expect(within(done).getByTestId('queue-status')).toHaveTextContent('Completed');
    expect(within(done).queryByRole('button', { name: /import|link/i })).toBeNull();
  });

  it('cancels or retries the imports of a batch together', async () => {
    const handlers = panel([
      link('https://example.com/1.mp4', { status: 'downloading' }),
      link('https://example.com/2.mp4', { status: 'queued' }),
      link('https://example.com/3.mp4', {
        status: 'failed',
        error: describeImportError('network'),
      }),
    ]);
    const progress = screen.getByTestId('import-progress');
    await userEvent.click(within(progress).getByRole('button', { name: 'Cancel imports' }));
    expect(handlers.onCancelImports).toHaveBeenCalledTimes(1);
    await userEvent.click(within(progress).getByRole('button', { name: 'Retry import' }));
    expect(handlers.onRetryImports).toHaveBeenCalledTimes(1);
  });

  it('keeps offering to retry failed imports after the others finished', () => {
    panel([
      link('https://example.com/1.mp4', {
        status: 'failed',
        error: describeImportError('network'),
      }),
      link('https://example.com/2.mp4', {
        status: 'failed',
        error: describeImportError('network'),
      }),
    ]);
    const progress = screen.getByTestId('import-progress');
    expect(progress).toHaveTextContent('2 links could not be imported.');
    expect(within(progress).queryByRole('progressbar')).toBeNull();
    expect(within(progress).getByRole('button', { name: 'Retry 2 imports' })).toBeEnabled();
  });

  it('tells downloads that stopped apart from links that failed', () => {
    panel([
      link('https://example.com/1.mp4', {
        status: 'interrupted',
        receivedBytes: 200_000,
        storage: 'opfs',
        error: describeImportError('interrupted', { pageClosed: true, receivedBytes: 200_000 }),
      }),
      link('https://example.com/2.mp4', {
        status: 'failed',
        error: describeImportError('network'),
      }),
    ]);
    const progress = screen.getByTestId('import-progress');
    expect(progress).toHaveTextContent(
      '1 download stopped before it finished. 1 link could not be imported.',
    );
    expect(within(progress).getByRole('button', { name: 'Retry 2 imports' })).toBeEnabled();
  });

  it('sums up the downloads of a batch', () => {
    panel([
      link('https://example.com/1.mp4', {
        status: 'downloading',
        receivedBytes: 10_000_000,
        totalBytes: 20_000_000,
      }),
      link('https://example.com/2.mp4', {
        status: 'downloading',
        receivedBytes: 5_000_000,
        totalBytes: 20_000_000,
      }),
      link('https://example.com/3.mp4', { status: 'queued' }),
      link('https://example.com/4.mp4', {
        status: 'failed',
        error: describeImportError('network'),
      }),
    ]);
    const progress = screen.getByTestId('import-progress');
    expect(progress).toHaveTextContent('Importing links: 2 in progress, 1 waiting, 1 failed.');
    expect(progress).toHaveTextContent('15 MB of 40 MB');
    expect(within(progress).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '37.5');
  });
});
