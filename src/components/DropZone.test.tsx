// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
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

  it('says in a complete sentence what to do once files are queued', () => {
    render(<DropZone onFiles={vi.fn()} dragging={false} compact />);
    const zone = screen.getByTestId('dropzone');
    expect(
      within(zone).getByText('Drag and drop more video or audio files here.'),
    ).toBeInTheDocument();
    // The sentence no longer runs on into the button on the other side of the zone.
    expect(zone).not.toHaveTextContent(/files here, or/);
    expect(within(zone).getByRole('button', { name: 'Add files' })).toBeInTheDocument();
  });

  it('opens the file picker from anywhere in the zone', async () => {
    const { container } = render(<DropZone onFiles={vi.fn()} dragging={false} compact />);
    const input = container.querySelector<HTMLInputElement>('#file-input')!;
    const click = vi.spyOn(input, 'click');
    await userEvent.click(screen.getByText('Drag and drop more video or audio files here.'));
    expect(click).toHaveBeenCalledOnce();
  });

  it('highlights the zone while files are dragged over it', () => {
    render(<DropZone onFiles={vi.fn()} dragging compact />);
    const zone = screen.getByTestId('dropzone');
    const files = { types: ['Files'] };
    fireEvent.dragEnter(zone, { dataTransfer: files });
    expect(zone).toHaveAttribute('data-over', 'true');
    expect(within(zone).getByText('Drop to add these files')).toBeInTheDocument();
    fireEvent.dragLeave(zone, { dataTransfer: files });
    expect(zone).not.toHaveAttribute('data-over');
    // Text being dragged is not a file and changes nothing.
    fireEvent.dragEnter(zone, { dataTransfer: { types: ['text/plain'] } });
    expect(zone).not.toHaveAttribute('data-over');
  });
});
