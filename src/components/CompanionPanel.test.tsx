// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CompanionStatus } from '../state/companion';
import { CompanionPanel, type CompanionPanelProps } from './CompanionPanel';

function setup(status: CompanionStatus, overrides: Partial<CompanionPanelProps> = {}) {
  const props: CompanionPanelProps = {
    status,
    seen: false,
    support: 'supported',
    port: 28726,
    origin: 'https://quangshuynh.github.io',
    onConnect: vi.fn(),
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
    onDisconnect: vi.fn(),
    onPortChange: vi.fn(),
    ...overrides,
  };
  const user = userEvent.setup();
  const view = render(<CompanionPanel {...props} />);
  const show = (next: CompanionStatus) =>
    view.rerender(<CompanionPanel {...props} status={next} />);
  return { props, user, show };
}

const PAIRING: CompanionStatus = {
  phase: 'pairing',
  version: '2.1.0',
  pairingId: 'pairing-1',
  confirming: false,
  problem: null,
};
const CONNECTED: CompanionStatus = { phase: 'connected', version: '2.1.0', ffmpeg: true };

describe('CompanionPanel', () => {
  it('is a quiet offer until it is used', async () => {
    const { props, user } = setup({ phase: 'idle' });
    expect(screen.getByRole('status')).toHaveTextContent('Companion (optional)');
    expect(screen.getByText('Set up the companion').closest('details')).not.toHaveAttribute('open');
    await user.click(screen.getByRole('button', { name: 'Connect companion' }));
    expect(props.onConnect).toHaveBeenCalledTimes(1);
  });

  it.each<[string, CompanionStatus, Partial<CompanionPanelProps>, string, string | null]>([
    ['not installed', { phase: 'absent' }, {}, 'Companion not found', 'Try again'],
    ['not running', { phase: 'absent' }, { seen: true }, 'Companion not running', 'Try again'],
    [
      'pairing required',
      { phase: 'available', version: '2.1.0', problem: null },
      {},
      'Companion found',
      'Connect companion',
    ],
    ['connected', CONNECTED, {}, 'Companion connected', 'Disconnect'],
    ['blocked', { phase: 'blocked', reason: 'denied' }, {}, 'Blocked by your browser', 'Try again'],
    [
      'permission not given',
      { phase: 'blocked', reason: 'unanswered' },
      {},
      'Try again, and choose Allow.',
      'Try again',
    ],
    [
      'companion too old',
      { phase: 'outdated', version: '1.0.0', update: 'companion' },
      {},
      'Companion 1.0.0 is too old for this page.',
      'Try again',
    ],
    [
      'page too old',
      { phase: 'outdated', version: '9.0.0', update: 'website' },
      {},
      'Companion 9.0.0 is newer than this page.',
      'Reload page',
    ],
    [
      'failed',
      { phase: 'failed', problem: { message: 'It broke.', hint: 'Mend it.' } },
      {},
      'Connection failed',
      'Try again',
    ],
  ])('says what to do when it is %s', (_name, status, overrides, text, button) => {
    setup(status, overrides);
    expect(screen.getByRole('status')).toHaveTextContent(text);
    expect(screen.getAllByRole('button').map((element) => element.textContent)).toEqual([button]);
  });

  it('shows the version and leaves out the setup steps once it is connected', async () => {
    const { props, user } = setup(CONNECTED);
    expect(screen.getByRole('status')).toHaveTextContent('Version 2.1.0.');
    expect(screen.queryByText('Set up the companion')).not.toBeInTheDocument();
    expect(screen.queryByText(/FFmpeg/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(props.onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('warns when FFmpeg is missing', () => {
    setup({ ...CONNECTED, ffmpeg: false });
    expect(screen.getByText(/did not find FFmpeg/)).toBeInTheDocument();
  });

  it('opens the setup steps when there is no companion, and lets the user close them', async () => {
    const { user, show } = setup({ phase: 'idle' });
    const details = screen.getByText('Set up the companion').closest('details')!;
    show({ phase: 'absent' });
    expect(details).toHaveAttribute('open');
    expect(within(details).getByText('start.cmd')).toBeInTheDocument();
    await user.click(screen.getByText('Set up the companion'));
    expect(details).not.toHaveAttribute('open');
    show({ phase: 'checking', asking: false });
    show({ phase: 'absent' });
    expect(details).not.toHaveAttribute('open');
  });

  it('mentions the permission only while the browser may be asking for it', () => {
    const { show } = setup({ phase: 'checking', asking: false });
    expect(screen.getByRole('status')).not.toHaveTextContent('Allow');
    show({ phase: 'checking', asking: true });
    expect(screen.getByRole('status')).toHaveTextContent('choose Allow');
  });

  it('does not cancel on a double click, but with Cancel', async () => {
    const { props, user, show } = setup({ phase: 'idle' });
    const button = screen.getByRole('button', { name: 'Connect companion' });
    await user.click(button);
    show({ phase: 'checking', asking: true });
    await user.click(button);
    expect(props.onConnect).toHaveBeenCalledTimes(1);
    expect(props.onCancel).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it('takes the code with the keyboard alone', async () => {
    const { props, user, show } = setup({ phase: 'checking', asking: false });
    show(PAIRING);
    const field = screen.getByRole('textbox', { name: 'Code' });
    expect(field).toHaveFocus();
    await user.keyboard('abcd-2345{Enter}');
    expect(props.onConfirm).toHaveBeenCalledExactlyOnceWith('abcd-2345');

    show({ ...PAIRING, confirming: true });
    await user.keyboard('{Enter}');
    expect(props.onConfirm).toHaveBeenCalledTimes(1);

    show({ ...PAIRING, problem: { message: 'That code is not right.', hint: '4 attempts left.' } });
    expect(screen.getByRole('alert')).toHaveTextContent('4 attempts left.');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(/not right/);
    // What was typed is there to be corrected.
    expect(field).toHaveValue('abcd-2345');
    await user.keyboard('{Escape}');
    expect(props.onCancel).toHaveBeenCalledTimes(1);
  });

  it('starts with an empty field for a new code', async () => {
    const { user, show } = setup(PAIRING);
    await user.type(screen.getByRole('textbox', { name: 'Code' }), 'OLD');
    show({ ...PAIRING, pairingId: 'pairing-2' });
    expect(screen.getByRole('textbox', { name: 'Code' })).toHaveValue('');
  });

  it('changes the port once a whole one was entered', async () => {
    const { props, user } = setup({ phase: 'absent' });
    const port = screen.getByRole('textbox', { name: /same port/ });
    expect(port).toHaveValue('28726');
    await user.clear(port);
    await user.type(port, '28800');
    expect(props.onPortChange).not.toHaveBeenCalled();
    await user.tab();
    expect(props.onPortChange).toHaveBeenCalledExactlyOnceWith(28800);

    for (const nonsense of ['0', '70000', '-1', 'port', ' ']) {
      await user.clear(port);
      await user.type(port, `${nonsense}{Enter}`);
      expect(port).toHaveValue('28726');
    }
    expect(props.onPortChange).toHaveBeenCalledTimes(1);
  });

  it('tells how to allow a copy of the site on another address', () => {
    const { props } = setup({ phase: 'absent' });
    expect(screen.queryByText(/This copy of Transcriber/)).not.toBeInTheDocument();
    render(<CompanionPanel {...props} origin="http://localhost:5173" />);
    expect(screen.getByText('--origin http://localhost:5173')).toBeInTheDocument();
  });

  it('does not offer to connect where that is impossible', () => {
    const { props } = setup({ phase: 'idle' }, { support: 'safari' });
    expect(screen.getByRole('status')).toHaveTextContent('Safari does not let websites connect');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    const { container } = render(<CompanionPanel {...props} support="mobile" />);
    expect(container).toBeEmptyDOMElement();
  });
});
