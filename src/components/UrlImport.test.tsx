// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { MediaSourceDescriptor } from '../lib/import/types';
import { createRemoteItem, type AddRemoteSummary } from '../state/store';
import { UrlImport, type CompanionAccessory } from './UrlImport';

/** Accepts every link once, the way the queue does. */
function queue() {
  const seen = new Set<string>();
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

function setup(
  options: { allowPrivateNetwork?: boolean; companion?: Partial<CompanionAccessory> } = {},
) {
  const onImport = queue();
  const onConnect = vi.fn();
  const user = userEvent.setup();
  const element = (companion: Partial<CompanionAccessory> = {}) => (
    <UrlImport
      onImport={onImport}
      allowPrivateNetwork={options.allowPrivateNetwork ?? false}
      compact={false}
      companion={{ connected: false, support: 'supported', onConnect, ...companion }}
    />
  );
  const { rerender } = render(element(options.companion));
  const input = screen.getByRole('textbox', { name: 'Link to a video or audio file' });
  return {
    onImport,
    onConnect,
    user,
    input,
    connect: () => rerender(element({ connected: true })),
  };
}

describe('UrlImport', () => {
  it('imports and transcribes a link when Enter is pressed', async () => {
    const { onImport, user, input } = setup();
    expect(input).toHaveAttribute('placeholder', 'https://example.com/video.mp4');

    await user.type(input, 'https://media.example.com/talk.mp4{Enter}');

    expect(onImport).toHaveBeenCalledTimes(1);
    const [descriptors, autoTranscribe] = onImport.mock.calls[0]!;
    expect(autoTranscribe).toBe(true);
    expect(descriptors[0]).toMatchObject({
      url: 'https://media.example.com/talk.mp4',
      host: 'media.example.com',
      provider: 'direct',
    });
    expect(input).toHaveValue('');
  });

  it('only adds the link to the queue with Import', async () => {
    const { onImport, user, input } = setup();
    await user.type(input, 'media.example.com/episode.mp3');
    await user.click(screen.getByRole('button', { name: 'Import' }));

    expect(onImport.mock.calls[0]?.[1]).toBe(false);
    // A link without a scheme is taken as https.
    expect(onImport.mock.calls[0]?.[0][0]?.url).toBe('https://media.example.com/episode.mp3');
  });

  it('explains why a link cannot be imported, and clears that once it is edited', async () => {
    const { onImport, user, input } = setup();
    await user.type(input, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ{Enter}');

    expect(onImport).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This is a YouTube video page, not a direct media file.',
    );
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveFocus();

    await user.type(input, 'x');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(input).not.toHaveAttribute('aria-invalid');
  });

  it('keeps a link that needs the companion until that is connected', async () => {
    const { onImport, onConnect, user, input, connect } = setup();
    await user.type(input, 'https://archive.org/details/town-hall{Enter}');
    expect(onImport).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Recordings on Internet Archive pages are imported through the companion, which is not connected.',
    );
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveValue('https://archive.org/details/town-hall');
    await user.click(screen.getByRole('button', { name: 'Connect companion' }));
    expect(onConnect).toHaveBeenCalledTimes(1);

    connect();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.type(input, '{Enter}');
    expect(onImport.mock.calls[0]?.[0][0]).toMatchObject({
      provider: 'companion',
      host: 'archive.org',
      classification: { sourceName: 'Internet Archive' },
    });
  });

  it('says so where the companion cannot be used', async () => {
    const { user, input } = setup({ companion: { support: 'mobile' } });
    await user.type(input, 'https://commons.wikimedia.org/wiki/File:Speech.ogg{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('app for computers with Windows, macOS');
    expect(screen.queryByRole('button', { name: 'Connect companion' })).not.toBeInTheDocument();
  });

  it('refuses unsafe links before anything is requested', async () => {
    const { onImport, user, input } = setup();
    for (const link of [
      'javascript:alert(1)',
      'file:///C:/recording.mp4',
      'https://user:secret@example.com/a.mp4',
      'http://192.168.1.20/a.mp4',
      'http://localhost:8080/a.mp4',
    ]) {
      await user.clear(input);
      await user.type(input, `${link}{Enter}`);
      expect(screen.getByRole('alert')).toBeInTheDocument();
    }
    expect(onImport).not.toHaveBeenCalled();
  });

  it('allows local addresses when that is turned on in Settings', async () => {
    const { onImport, user, input } = setup({ allowPrivateNetwork: true });
    await user.type(input, 'https://192.168.1.20/a.mp4{Enter}');
    expect(onImport).toHaveBeenCalledTimes(1);
  });

  it('asks for a link when the field is empty', async () => {
    const { onImport, user } = setup();
    await user.click(screen.getByRole('button', { name: 'Import and transcribe' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Paste or type a link');
    expect(onImport).not.toHaveBeenCalled();
  });

  it('says when the link is already in the queue', async () => {
    const { user, input } = setup();
    await user.type(input, 'https://example.com/a.mp4{Enter}');
    await user.type(input, 'https://example.com/a.mp4{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('This link is already in the queue.');
    expect(input).toHaveValue('https://example.com/a.mp4');
  });

  it('pastes the first link from the clipboard and checks it', async () => {
    const { onImport, user, input } = setup();
    await navigator.clipboard.writeText('\n  https://www.tiktok.com/@someone/video/123  \n');
    await user.click(screen.getByRole('button', { name: 'Paste from clipboard' }));

    // Reading the clipboard takes a moment: the link arrives after the click.
    await waitFor(() => expect(input).toHaveValue('https://www.tiktok.com/@someone/video/123'));
    expect(input).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('This is a TikTok video page');
    expect(onImport).not.toHaveBeenCalled();
  });

  it('explains how to paste when the browser does not allow reading the clipboard', async () => {
    const { user, input } = setup();
    vi.spyOn(navigator.clipboard, 'readText').mockRejectedValue(
      new DOMException('Read permission denied.', 'NotAllowedError'),
    );
    await user.click(screen.getByRole('button', { name: 'Paste from clipboard' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      "Your browser didn't allow reading the clipboard.",
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Ctrl+V');
    expect(input).toHaveFocus();
  });

  it('describes which links work and that media comes straight from the website', () => {
    setup();
    expect(
      screen.getByText(/URL imports retrieve media directly from the source website/),
    ).toBeInTheDocument();
    expect(screen.getByText('Which links work?')).toBeInTheDocument();
  });
});
