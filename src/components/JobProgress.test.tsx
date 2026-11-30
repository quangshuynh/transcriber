// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createJobState, type JobState } from '../state/job';
import type { QueueItem } from '../state/types';
import { JobProgress } from './JobProgress';

function item(job: Partial<JobState>): QueueItem {
  const base = createJobState(60);
  return {
    id: 'a',
    file: null,
    name: 'talk.mp4',
    size: 1,
    lastModified: 1,
    mimeType: 'video/mp4',
    kind: 'video',
    addedAt: 0,
    probe: { status: 'pending' },
    selectedTrackId: null,
    job: { ...base, ...job },
  };
}

describe('JobProgress', () => {
  it('warns when the transcript could not be saved', () => {
    render(
      <JobProgress
        item={item({
          status: 'completed',
          saveError: 'This transcript is not saved in this browser. Download it to keep it.',
        })}
        filesRemaining={0}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This transcript is not saved in this browser. Download it to keep it.',
    );
  });

  it('shows no warning when the transcript is saved', () => {
    render(<JobProgress item={item({ status: 'completed' })} filesRemaining={0} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
