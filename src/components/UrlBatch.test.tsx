// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { MediaSourceDescriptor } from '../lib/import/types';
import { createRemoteItem, type AddRemoteSummary } from '../state/store';
import { MAX_BATCH_LINKS } from './UrlBatch';
import { UrlImport } from './UrlImport';

function queue(already: string[] = []) {
  const seen = new Set<string>(already);
  return vi.fn(
    (descriptors: readonly MediaSourceDescriptor[], autoTranscribe: boolean): AddRemoteSummary => {
      const added = [];
      const duplicates = [];
      for (const descriptor of descriptors) {
        if (seen.has(descriptor.url)) duplicates.push(descriptor);
        else {
          seen.add(descriptor.url);
          added.push(createRemoteItem(descriptor, autoTranscribe));
        }
      }
      return { added, duplicates };
    },
  );
}

function setup(already: string[] = []) {
  const onImport = queue(already);
  const user = userEvent.setup();
  const element = (connected: boolean) => (
    <UrlImport
      onImport={onImport}
      allowPrivateNetwork={false}
      compact={false}
      companion={{ connected, support: 'supported', onConnect: vi.fn() }}
    />
  );
  const { rerender } = render(element(false));
  return { onImport, user, connect: () => rerender(element(true)) };
}

async function openBatch(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText('Import several links'));
  return screen.getByRole('textbox', { name: 'Links, one per line' });
}

/** Sets the list as if it had been pasted (typing newlines one key at a time is slow). */
function fill(box: HTMLElement, lines: string[]) {
  fireEvent.change(box, { target: { value: lines.join('\n') } });
}

describe('importing several links', () => {
  it('holds back links that need the companion until that is connected', async () => {
    const { onImport, user, connect } = setup();
    const box = await openBatch(user);
    fill(box, ['https://archive.org/details/town-hall', 'https://cdn.example.com/part-1.mp4']);
    expect(screen.getByText(/1 link ready to import, 1 cannot be imported/)).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Links that cannot be imported' })).toHaveTextContent(
      'imported through the companion, which is not connected',
    );
    await user.click(screen.getByRole('button', { name: 'Import and transcribe 1 link' }));
    expect(box).toHaveValue('https://archive.org/details/town-hall');

    connect();
    await user.click(screen.getByRole('button', { name: 'Import and transcribe 1 link' }));
    expect(onImport.mock.calls.map(([links]) => links.map((link) => link.provider))).toEqual([
      ['direct'],
      ['companion'],
    ]);
    expect(box).toHaveValue('');
  });

  it('imports the links that can be imported, in order, and keeps the rest', async () => {
    const { onImport, user } = setup();
    const box = await openBatch(user);
    fill(box, [
      'https://cdn.example.com/part-1.mp4?token=abc&part=1',
      '# a comment',
      '',
      'https://www.youtube.com/watch?v=abc123',
      'https://cdn.example.com/part-2.mp3',
      'https://cdn.example.com/part-1.mp4?token=abc&part=1',
      'not a link at all',
      'cdn.example.com/part-3.wav',
    ]);

    expect(screen.getByText(/3 links ready to import, 2 cannot be imported/)).toBeInTheDocument();
    expect(screen.getByText(/1 repeated link skipped/)).toBeInTheDocument();
    const problems = screen.getByRole('list', { name: 'Links that cannot be imported' });
    expect(within(problems).getAllByRole('listitem')).toHaveLength(2);
    expect(problems).toHaveTextContent('Line 4:');
    expect(problems).toHaveTextContent('This is a YouTube video page');
    expect(problems).toHaveTextContent('Line 7:');

    await user.click(screen.getByRole('button', { name: 'Import and transcribe 3 links' }));

    expect(onImport).toHaveBeenCalledTimes(1);
    const [descriptors, autoTranscribe] = onImport.mock.calls[0]!;
    expect(autoTranscribe).toBe(true);
    // In the order given, the repeated link once, query strings kept as they were.
    expect(descriptors.map((descriptor) => descriptor.url)).toEqual([
      'https://cdn.example.com/part-1.mp4?token=abc&part=1',
      'https://cdn.example.com/part-2.mp3',
      'https://cdn.example.com/part-3.wav',
    ]);
    expect(box).toHaveValue('https://www.youtube.com/watch?v=abc123\nnot a link at all');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Added 3 links to the queue; each is transcribed once it has downloaded. 2 links could not be imported and are still in the box.',
    );
    expect(box).toHaveFocus();
  });

  it('only queues the links with Import', async () => {
    const { onImport, user } = setup();
    const box = await openBatch(user);
    fill(box, ['https://example.com/a.mp4', 'https://example.com/b.mp4']);
    await user.click(screen.getByRole('button', { name: 'Import 2 links' }));
    expect(onImport.mock.calls[0]?.[1]).toBe(false);
    expect(box).toHaveValue('');
  });

  it('reports links that were already in the queue', async () => {
    const { user } = setup(['https://example.com/a.mp4']);
    const box = await openBatch(user);
    fill(box, ['https://example.com/a.mp4', 'https://example.com/b.mp4']);
    await user.click(screen.getByRole('button', { name: 'Import 2 links' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Added 1 link to the queue. 1 link was already in the queue.',
    );
  });

  it('cannot import a list with nothing importable in it', async () => {
    const { onImport, user } = setup();
    const box = await openBatch(user);
    expect(screen.getByText(/Paste links, one per line/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import and transcribe links' })).toBeDisabled();
    fill(box, ['javascript:alert(1)', 'file:///etc/passwd']);
    expect(screen.getByText(/0 links ready to import, 2 cannot be imported/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import and transcribe links' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Import links' })).toBeDisabled();
    expect(onImport).not.toHaveBeenCalled();
  });

  it(`refuses more than ${MAX_BATCH_LINKS} links at once`, async () => {
    const { user } = setup();
    const box = await openBatch(user);
    fill(
      box,
      Array.from({ length: MAX_BATCH_LINKS + 1 }, (_, index) => `https://example.com/${index}.mp4`),
    );
    expect(screen.getByText(/Up to 500 links can be imported at a time/)).toBeInTheDocument();
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(
      screen.getByRole('button', { name: `Import ${MAX_BATCH_LINKS + 1} links` }),
    ).toBeDisabled();
  });

  it('sends several links pasted from the clipboard to the list', async () => {
    const { user } = setup();
    await navigator.clipboard.writeText('https://example.com/a.mp4\nhttps://example.com/b.mp4\n');
    await user.click(screen.getByRole('button', { name: 'Paste from clipboard' }));

    // Reading the clipboard takes a moment: the links arrive after the click.
    const box = screen.getByRole('textbox', { name: 'Links, one per line' });
    await waitFor(() =>
      expect(box).toHaveValue('https://example.com/a.mp4\nhttps://example.com/b.mp4'),
    );
    expect(box).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Link to a video or audio file' })).toHaveValue('');
  });

  it('sends several links pasted into the one-line field to the list', async () => {
    const { user } = setup();
    const input = screen.getByRole('textbox', { name: 'Link to a video or audio file' });
    await user.click(input);
    await user.paste('https://example.com/a.mp4\r\nhttps://example.com/b.mp4');

    expect(input).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Links, one per line' })).toHaveValue(
      'https://example.com/a.mp4\nhttps://example.com/b.mp4',
    );
  });
});
