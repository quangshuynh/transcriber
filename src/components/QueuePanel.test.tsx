// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaInfo } from '../lib/media/types';
import { createJobState, type JobState, type JobStatus } from '../state/job';
import { INITIAL_QUEUE_STATE, type QueueState } from '../state/queue';
import type { QueueItem } from '../state/types';
import type * as Bytes from '../lib/format/bytes';
import { QueuePanel, type QueueActions } from './QueuePanel';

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
  };
}

function panel(items: QueueItem[], queue: Partial<QueueState> = {}, handlers = actions()) {
  render(
    <QueuePanel
      items={items}
      queue={{ ...INITIAL_QUEUE_STATE, ...queue }}
      selectedItemId={null}
      actions={handlers}
    />,
  );
  return handlers;
}

const row = (name: string) =>
  screen.getAllByTestId('queue-row').find((element) => element.textContent?.includes(name))!;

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
