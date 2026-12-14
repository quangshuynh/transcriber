// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { unzipSync, strFromU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRemoteSource } from '../lib/import/types';
import { checkMediaUrl } from '../lib/import/url';
import type { TranscriptSegment } from '../lib/transcript/types';
import { createJobState, type JobState } from '../state/job';
import { DEFAULT_SETTINGS } from '../state/settings';
import { useAppStore } from '../state/store';
import type { QueueItem } from '../state/types';
import type * as Export from '../lib/export';
import { ExportPanel } from './ExportPanel';

/** Counts how often the whole export is built (the real builder still does the work). */
const builds = vi.hoisted(() => ({ count: 0 }));
vi.mock('../lib/export', async (importOriginal) => {
  const actual = await importOriginal<typeof Export>();
  return {
    ...actual,
    exportTranscript: (...args: Parameters<typeof actual.exportTranscript>) => {
      builds.count += 1;
      return actual.exportTranscript(...args);
    },
  };
});

const SEGMENTS: TranscriptSegment[] = [
  { id: 's1', start: 0, end: 5, text: "Welcome to today's video." },
  { id: 's2', start: 16, end: 20, text: 'Here is the first point.' },
];

function makeItem(job: Partial<JobState> = {}, name = 'my-video.mp4'): QueueItem {
  const base = createJobState(60);
  return {
    id: name,
    file: null,
    name,
    size: 1,
    lastModified: 0,
    mimeType: 'video/mp4',
    kind: 'video',
    addedAt: 0,
    probe: { status: 'pending' },
    selectedTrackId: null,
    job: {
      ...base,
      status: 'completed',
      segments: SEGMENTS,
      language: 'en',
      progress: { ...base.progress, processedSec: 60, totalSec: 60 },
      ...job,
    },
  };
}

/** An item whose media was imported from a signed link. */
function importedItem(): QueueItem {
  const check = checkMediaUrl(
    'https://cdn.example.com/talks/keynote.mp4?X-Amz-Signature=secret123&v=2',
    { allowPrivateNetwork: false, pageProtocol: 'https:' },
  );
  if (!check.ok) throw new Error('invalid link');
  const source = createRemoteSource(check.descriptor, false);
  return {
    ...makeItem({}, 'keynote.mp4'),
    source: { ...source, importedAt: 1, import: { ...source.import, status: 'ready' } },
  };
}

let saved: { name: string; blob: Blob }[] = [];

beforeEach(() => {
  useAppStore.setState({ settings: { ...DEFAULT_SETTINGS } });
  saved = [];
  const blobs = new Map<string, Blob>();
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    const url = `blob:test/${blobs.size}`;
    blobs.set(url, blob as Blob);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, blob: blobs.get(this.href)! });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ExportPanel', () => {
  it('downloads a complete transcript as Markdown named after the source', async () => {
    render(<ExportPanel item={makeItem()} completedItems={[]} />);
    expect(screen.getByText('my-video.md')).toBeInTheDocument();
    expect(screen.queryByTestId('partial-notice')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(saved).toHaveLength(1);
    expect(saved[0]?.name).toBe('my-video.md');
    const markdown = await saved[0]!.blob.text();
    expect(markdown).toBe(
      [
        '# my-video',
        '',
        '- Source: my-video.mp4',
        '- Duration: 00:01:00',
        '- Language: English',
        '',
        '## Transcript',
        '',
        '[00:00:00]',
        "Welcome to today's video.",
        '',
        '[00:00:16]',
        'Here is the first point.',
        '',
      ].join('\n'),
    );
  });

  it('labels a transcript that is still running as partial', async () => {
    const item = makeItem({
      status: 'transcribing',
      progress: { ...createJobState(60).progress, processedSec: 30, totalSec: 60 },
    });
    render(<ExportPanel item={item} completedItems={[]} />);
    expect(screen.getByTestId('partial-notice')).toHaveTextContent(
      'Still transcribing. Exporting now saves the text up to 00:00:30',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Download partial transcript' }));
    expect(saved[0]?.name).toBe('my-video (partial).md');
    expect(await saved[0]!.blob.text()).toContain(
      '- Status: Partial, transcribed up to 00:00:30 of 00:01:00',
    );
  });

  it('shows transcript text in the preview as text, never as markup', () => {
    const hostile = '<img src=x onerror=alert(1)><script>alert(1)</script> **bold**';
    const { container } = render(
      <ExportPanel
        item={makeItem({ segments: [{ id: 'x', start: 0, end: 1, text: hostile }] })}
        completedItems={[]}
      />,
    );
    const preview = screen.getByTestId('export-preview');
    expect(preview).toHaveTextContent(hostile);
    expect(container.querySelector('img, script, strong')).toBeNull();
  });

  it('copies the selected format to the clipboard', async () => {
    const user = userEvent.setup();
    render(<ExportPanel item={makeItem()} completedItems={[]} />);
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await navigator.clipboard.readText()).toContain("[00:00:00]\nWelcome to today's video.");
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('switches formats and remembers the choice', async () => {
    render(<ExportPanel item={makeItem()} completedItems={[]} />);
    await userEvent.selectOptions(screen.getByLabelText('Format'), 'srt');
    expect(screen.getByText('my-video.srt')).toBeInTheDocument();
    expect(screen.getByTestId('export-preview')).toHaveTextContent(
      '1 00:00:00,000 --> 00:00:05,000',
    );
    expect(useAppStore.getState().settings.exportFormat).toBe('srt');
  });

  it('applies the Markdown layout presets', async () => {
    render(<ExportPanel item={makeItem()} completedItems={[]} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Minimal' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Markdown' }));
    expect(screen.getByTestId('export-preview').textContent).toBe(
      "Welcome to today's video.\n\nHere is the first point.\n",
    );
    expect(screen.getByRole('checkbox', { name: 'Title and details' })).not.toBeChecked();
  });

  it('offers the original text only when the transcript was edited', async () => {
    const { rerender } = render(<ExportPanel item={makeItem()} completedItems={[]} />);
    expect(screen.queryByRole('checkbox', { name: /original text/ })).toBeNull();

    rerender(
      <ExportPanel item={makeItem({ edits: { s1: 'Hello there.' } })} completedItems={[]} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(await saved[0]!.blob.text()).toContain('Hello there.');

    await userEvent.click(screen.getByRole('checkbox', { name: /original text/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(await saved[1]!.blob.text()).toContain("Welcome to today's video.");
  });

  it('downloads every completed transcript in one ZIP file', async () => {
    const first = makeItem();
    const second = makeItem({}, 'interview.mov');
    const { rerender } = render(<ExportPanel item={first} completedItems={[first]} />);
    expect(screen.queryByRole('button', { name: /as ZIP/ })).toBeNull();

    rerender(<ExportPanel item={first} completedItems={[first, second]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Download all 2 as ZIP' }));
    expect(saved[0]?.name).toBe('transcripts.zip');
    const entries = unzipSync(new Uint8Array(await saved[0]!.blob.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual(['interview.md', 'my-video.md']);
    expect(strFromU8(entries['interview.md']!)).toContain('# interview');
  });

  it('names the link an imported recording came from, without its signature', async () => {
    render(<ExportPanel item={importedItem()} completedItems={[]} />);
    const preview = screen.getByTestId('export-preview');
    expect(preview).toHaveTextContent('Source: https://cdn.example.com/talks/keynote.mp4?v=2');
    expect(screen.getByText(/Access tokens and signatures in the link are left out/)).toBeVisible();

    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    const markdown = await saved[0]!.blob.text();
    expect(markdown).toContain('- Source: https://cdn.example.com/talks/keynote.mp4?v=2');
    expect(markdown).not.toContain('secret123');
  });

  it('leaves the link out when Source link is turned off, and remembers it', async () => {
    render(<ExportPanel item={importedItem()} completedItems={[]} />);
    const toggle = screen.getByRole('checkbox', { name: 'Source link' });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    expect(useAppStore.getState().settings.exportSourceUrl).toBe(false);
    expect(screen.getByTestId('export-preview')).toHaveTextContent('Source: keynote.mp4');
    expect(screen.getByTestId('export-preview')).not.toHaveTextContent('cdn.example.com');
  });

  it('offers the Source link choice only for imported recordings', () => {
    render(<ExportPanel item={makeItem()} completedItems={[]} />);
    expect(screen.queryByRole('checkbox', { name: 'Source link' })).toBeNull();
  });

  it('does not rebuild the export while only the text being decoded changes', () => {
    const working = makeItem({ status: 'transcribing' });
    const decoding = (text: string) => ({
      ...working,
      job: { ...working.job, partial: { text, startSec: 21 } },
    });
    const { rerender } = render(<ExportPanel item={working} completedItems={[]} />);
    const before = builds.count;
    // The model reports the words it is decoding several times a second.
    for (const text of ['And', 'And here', 'And here is']) {
      rerender(<ExportPanel item={decoding(text)} completedItems={[]} />);
    }
    expect(builds.count).toBe(before);

    // A finished part of the recording does change what is exported.
    const segments = [...SEGMENTS, { id: 's3', start: 21, end: 25, text: 'And here is more.' }];
    rerender(
      <ExportPanel item={{ ...working, job: { ...working.job, segments } }} completedItems={[]} />,
    );
    expect(builds.count).toBeGreaterThan(before);
    expect(screen.getByTestId('export-preview')).toHaveTextContent('And here is more.');
  });
});
