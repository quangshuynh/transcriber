// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickFile } from './file-access';

const inputs = () => document.querySelectorAll<HTMLInputElement>('input[type="file"]');

function choose(input: HTMLInputElement, file: File) {
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
}

afterEach(() => {
  vi.useRealTimers();
  for (const input of inputs()) input.remove();
});

describe('pickFile', () => {
  it('resolves with the chosen file and removes its input', async () => {
    const picked = pickFile();
    const [input] = inputs();
    if (!input) throw new Error('no file input');
    const file = new File(['x'], 'talk.mp4');
    choose(input, file);
    await expect(picked).resolves.toBe(file);
    expect(inputs()).toHaveLength(0);
  });

  it('keeps a file chosen just after the dialog reports closing', async () => {
    // Firefox can fire "cancel" just before "change".
    vi.useFakeTimers();
    const picked = pickFile();
    const [input] = inputs();
    if (!input) throw new Error('no file input');
    input.dispatchEvent(new Event('cancel'));
    const file = new File(['x'], 'talk.mp4');
    choose(input, file);
    await vi.advanceTimersByTimeAsync(1500);
    await expect(picked).resolves.toBe(file);
  });

  it('settles an earlier picker that never reported back when a new one opens', async () => {
    // Browsers without the "cancel" event say nothing when the dialog is dismissed.
    const first = pickFile();
    const second = pickFile();
    await expect(first).resolves.toBeNull();
    expect(inputs()).toHaveLength(1);
    const [input] = inputs();
    if (!input) throw new Error('no file input');
    const file = new File(['x'], 'talk.mp4');
    choose(input, file);
    await expect(second).resolves.toBe(file);
  });
});
