// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ImportSettings } from './ImportSettings';

describe('import settings', () => {
  it('changes how many links download at a time', async () => {
    const onChange = vi.fn();
    render(<ImportSettings concurrency={2} allowLocalNetwork={false} onChange={onChange} />);
    const select = screen.getByRole('combobox', { name: 'Downloads at a time' });
    expect(select).toHaveValue('2');
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
    await userEvent.selectOptions(select, '4');
    expect(onChange).toHaveBeenCalledWith({ importConcurrency: 4 });
  });

  it('keeps links to local addresses off unless turned on, and says why', async () => {
    const onChange = vi.fn();
    render(<ImportSettings concurrency={2} allowLocalNetwork={false} onChange={onChange} />);
    const box = screen.getByRole('checkbox', {
      name: /Allow links to this device and the local network/,
    });
    expect(box).not.toBeChecked();
    expect(screen.getByText(/cannot reach devices on your network/)).toBeInTheDocument();
    await userEvent.click(box);
    expect(onChange).toHaveBeenCalledWith({ allowLocalNetworkImports: true });
  });
});
