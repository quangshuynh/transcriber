import { beforeEach, describe, expect, it } from 'vitest';
import { checkMediaUrl } from '../lib/import/url';
import { INITIAL_QUEUE_STATE } from './queue';
import { createRemoteItem, useAppStore } from './store';

function link(url: string) {
  const check = checkMediaUrl(url, { allowPrivateNetwork: false, pageProtocol: 'https:' });
  if (!check.ok) throw new Error(check.error.message);
  return check.descriptor;
}

beforeEach(() => {
  useAppStore.setState({ items: [], queue: INITIAL_QUEUE_STATE });
});

describe('items from links', () => {
  it('names the item after the link and waits for its media', () => {
    const item = createRemoteItem(
      link('https://cdn.example.com/talks/Annual%20Review.m4a?X-Amz-Signature=secret'),
      true,
    );
    expect(item).toMatchObject({
      file: null,
      name: 'Annual Review.m4a',
      size: 0,
      kind: 'audio',
      probe: { status: 'pending' },
      job: { status: 'waiting' },
      source: {
        type: 'url',
        provider: 'direct',
        host: 'cdn.example.com',
        metadata: null,
        import: { status: 'queued', autoTranscribe: true, attempts: 0 },
      },
    });
    // The full link is kept for downloading; only the shown one hides the signature.
    expect(item.source?.url).toContain('X-Amz-Signature=secret');
    expect(item.source?.displayUrl).not.toContain('secret');
    expect(item.source?.redacted).toBe(true);
  });

  it('guesses the kind from the link, or leaves it unknown', () => {
    expect(createRemoteItem(link('https://example.com/clip.webm'), false).kind).toBe('video');
    expect(createRemoteItem(link('https://example.com/download?id=7'), false)).toMatchObject({
      kind: 'unknown',
      name: 'download',
    });
  });

  it('adds links in order and skips ones already in the queue', () => {
    const { addRemoteItems } = useAppStore.getState();
    const first = addRemoteItems([
      { descriptor: link('https://example.com/a.mp4'), autoTranscribe: false },
      { descriptor: link('https://example.com/b.mp4'), autoTranscribe: true },
    ]);
    expect(first.added.map((item) => item.name)).toEqual(['a.mp4', 'b.mp4']);

    const second = addRemoteItems([
      { descriptor: link('https://example.com/b.mp4'), autoTranscribe: false },
      { descriptor: link('https://example.com/c.mp4'), autoTranscribe: false },
      { descriptor: link('https://example.com/c.mp4'), autoTranscribe: false },
    ]);
    expect(second.added.map((item) => item.name)).toEqual(['c.mp4']);
    expect(second.duplicates.map((descriptor) => descriptor.url)).toEqual([
      'https://example.com/b.mp4',
      'https://example.com/c.mp4',
    ]);
    expect(useAppStore.getState().items.map((item) => item.name)).toEqual([
      'a.mp4',
      'b.mp4',
      'c.mp4',
    ]);
  });

  it('treats links that differ in their query as different recordings', () => {
    const { added } = useAppStore.getState().addRemoteItems([
      { descriptor: link('https://example.com/watch.mp4?part=1'), autoTranscribe: false },
      { descriptor: link('https://example.com/watch.mp4?part=2'), autoTranscribe: false },
    ]);
    expect(added).toHaveLength(2);
  });
});
