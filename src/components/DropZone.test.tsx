// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DropZone } from './DropZone';

describe('DropZone', () => {
  it('passes selected files to the callback and resets the input', async () => {
    const onFiles = vi.fn();
    const { container } = render(<DropZone onFiles={onFiles} dragging={false} compact={false} />);
    const input = container.querySelector<HTMLInputElement>('#file-input');
    expect(input).not.toBeNull();

    const files = [
      new File(['a'], 'lecture.mp4', { type: 'video/mp4' }),
      new File(['b'], 'notes.m4a', { type: 'audio/mp4' }),
    ];
    await userEvent.upload(input!, files);

    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles.mock.calls[0]?.[0].map((file: File) => file.name)).toEqual([
      'lecture.mp4',
      'notes.m4a',
    ]);
    expect(input!.value).toBe('');
  });

  it('offers a keyboard-reachable button that opens the picker', async () => {
    const { container } = render(<DropZone onFiles={vi.fn()} dragging={false} compact={false} />);
    const input = container.querySelector<HTMLInputElement>('#file-input')!;
    const click = vi.spyOn(input, 'click');
    const button = screen.getByRole('button', { name: 'Choose files' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(click).toHaveBeenCalled();
  });

  it('accepts multiple common video and audio formats', () => {
    const { container } = render(<DropZone onFiles={vi.fn()} dragging={false} compact={false} />);
    const input = container.querySelector<HTMLInputElement>('#file-input')!;
    expect(input.multiple).toBe(true);
    for (const ext of ['.mp4', '.mov', '.mkv', '.webm', '.mp3', '.wav', '.m4a', '.flac', '.ogg']) {
      expect(input.accept).toContain(ext);
    }
  });

  it('switches copy while a file is dragged over the window', () => {
    render(<DropZone onFiles={vi.fn()} dragging compact={false} />);
    expect(screen.getByText('Drop to add files')).toBeInTheDocument();
    expect(screen.getByTestId('dropzone')).toHaveAttribute('data-dragging', 'true');
  });
});
