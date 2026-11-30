// @vitest-environment jsdom
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { JobRecord, StoredJobStatus } from '../lib/storage/db';
import { HistorySettings } from './HistorySettings';

const storage = vi.hoisted(() => ({
  records: [] as unknown[],
  elsewhere: new Set<string>(),
  cleared: [] as ReadonlySet<string>[],
}));

vi.mock('../services/persistence', () => ({
  persistence: {
    history: async () => storage.records,
    remove: async () => undefined,
    clear: async (keep: ReadonlySet<string>) => {
      storage.cleared.push(keep);
    },
  },
}));
vi.mock('../services/job-locks', () => ({
  jobsOpenElsewhere: async () => storage.elsewhere,
  claimJob: async () => true,
  releaseJob: () => undefined,
}));
vi.mock('../services/file-access', () => ({ supportsFileHandles: () => false }));

function record(id: string, status: StoredJobStatus): JobRecord {
  return {
    id,
    file: { name: `${id}.mp4` },
    status,
    updatedAt: 1,
    totalSec: 60,
  } as unknown as JobRecord;
}

function view() {
  return (
    <HistorySettings
      persistHistory
      rememberFileAccess={false}
      persistenceError={null}
      onChange={() => undefined}
      onOpen={() => undefined}
      openHere={new Set(['here'])}
      refreshKey={0}
    />
  );
}

async function row(name: string) {
  const list = await screen.findByTestId('history-list');
  const item = within(list)
    .getAllByRole('listitem')
    .find((candidate) => candidate.textContent?.includes(name));
  if (!item) throw new Error(`no row for ${name}`);
  return within(item);
}

describe('HistorySettings', () => {
  it('leaves transcripts that are open in a tab alone', async () => {
    storage.records = [
      record('here', 'running'),
      record('elsewhere', 'paused'),
      record('saved', 'completed'),
    ];
    storage.elsewhere = new Set(['elsewhere']);
    render(view());

    const elsewhere = await row('elsewhere.mp4');
    expect(elsewhere.getByText('Open in another tab')).toBeInTheDocument();
    expect(elsewhere.getByRole('button', { name: 'Open' })).toBeDisabled();
    expect(elsewhere.getByRole('button', { name: 'Delete' })).toBeDisabled();

    // A transcript in this tab's list opens (it is selected) but is not deleted under it.
    const here = await row('here.mp4');
    expect(here.getByRole('button', { name: 'Open' })).toBeEnabled();
    expect(here.getByRole('button', { name: 'Delete' })).toBeDisabled();

    const saved = await row('saved.mp4');
    expect(saved.getByRole('button', { name: 'Open' })).toBeEnabled();
    expect(saved.getByRole('button', { name: 'Delete' })).toBeEnabled();
  });

  it('keeps open transcripts when deleting all', async () => {
    storage.records = [record('here', 'running'), record('elsewhere', 'paused')];
    storage.elsewhere = new Set(['elsewhere']);
    storage.cleared = [];
    render(view());
    await userEvent.click(
      await screen.findByRole('button', { name: 'Delete all saved transcripts' }),
    );
    await waitFor(() => expect(storage.cleared).toHaveLength(1));
    expect(storage.cleared[0]).toEqual(new Set(['here', 'elsewhere']));
  });
});
