// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { AddMedia, type AddMode } from './AddMedia';

function Harness({ dragging = false }: { dragging?: boolean }) {
  const [mode, setMode] = useState<AddMode>('files');
  return (
    <AddMedia
      mode={mode}
      onModeChange={setMode}
      dragging={dragging}
      compact={false}
      files={<p>Drop zone</p>}
      url={<input aria-label="Link" />}
    />
  );
}

describe('AddMedia', () => {
  it('starts on Upload files and switches to Import from URL', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const upload = screen.getByRole('tab', { name: 'Upload files' });
    const url = screen.getByRole('tab', { name: 'Import from URL' });
    expect(upload).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Drop zone');

    await user.click(url);

    expect(url).toHaveAttribute('aria-selected', 'true');
    expect(upload).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tabpanel')).toContainElement(screen.getByLabelText('Link'));
    // The other panel stays in the page (what was typed survives), hidden.
    expect(screen.getByText('Drop zone').closest('[role="tabpanel"]')).toHaveAttribute('hidden');
  });

  it('moves between tabs with the arrow keys, keeping one tab stop', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const upload = screen.getByRole('tab', { name: 'Upload files' });
    const url = screen.getByRole('tab', { name: 'Import from URL' });
    expect(upload).toHaveAttribute('tabindex', '0');
    expect(url).toHaveAttribute('tabindex', '-1');

    upload.focus();
    await user.keyboard('{ArrowRight}');
    expect(url).toHaveFocus();
    expect(url).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowRight}');
    expect(upload).toHaveFocus();
    await user.keyboard('{End}');
    expect(url).toHaveFocus();
    await user.keyboard('{Home}');
    expect(upload).toHaveFocus();
  });

  it('labels each panel with its tab', () => {
    render(<Harness />);
    const panel = screen.getByRole('tabpanel', { name: 'Upload files' });
    expect(screen.getByRole('tab', { name: 'Upload files' })).toHaveAttribute(
      'aria-controls',
      panel.id,
    );
  });

  it('shows the drop zone while files are dragged over the page', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness />);
    await user.click(screen.getByRole('tab', { name: 'Import from URL' }));
    rerender(<Harness dragging />);
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Drop zone');
  });
});
