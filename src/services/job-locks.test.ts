import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocks } from '../../tests/helpers/locks';
import type * as JobLocks from './job-locks';

let tab: typeof JobLocks;
let shared: ReturnType<typeof createLocks>;

beforeEach(async () => {
  shared = createLocks();
  vi.stubGlobal('navigator', { locks: shared.locks });
  // A fresh module per test: each test is a newly opened tab.
  vi.resetModules();
  tab = await import('./job-locks');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('job locks', () => {
  it('claims a job for this tab until it is released', async () => {
    expect(await tab.claimJob('a')).toBe(true);
    expect(shared.isHeld('transcriber-job-a')).toBe(true);
    // A job this tab holds is not open elsewhere.
    expect(await tab.jobsOpenElsewhere()).toEqual(new Set());
    tab.releaseJob('a');
    await settle();
    expect(shared.isHeld('transcriber-job-a')).toBe(false);
  });

  it('refuses a job another tab has open, and reports it', async () => {
    shared.holdElsewhere('transcriber-job-b');
    expect(await tab.claimJob('b')).toBe(false);
    expect(await tab.jobsOpenElsewhere()).toEqual(new Set(['b']));
  });

  it('waits for a reloading page to let go of a job', async () => {
    const release = shared.holdElsewhere('transcriber-job-c');
    setTimeout(release, 30);
    expect(await tab.claimJob('c', 1000)).toBe(true);
  });

  it('gives up waiting when the other tab keeps the job', async () => {
    shared.holdElsewhere('transcriber-job-d');
    expect(await tab.claimJob('d', 30)).toBe(false);
  });

  it('keeps claims in step with the list', async () => {
    // Claimed while being recovered, before it is in the list: must stay claimed.
    expect(await tab.claimJob('recovered')).toBe(true);
    tab.syncJobClaims(['a', 'b']);
    await settle();
    expect(shared.isHeld('transcriber-job-a')).toBe(true);
    expect(shared.isHeld('transcriber-job-b')).toBe(true);

    tab.syncJobClaims(['b', 'recovered']);
    await settle();
    expect(shared.isHeld('transcriber-job-a')).toBe(false);
    expect(shared.isHeld('transcriber-job-b')).toBe(true);
    expect(shared.isHeld('transcriber-job-recovered')).toBe(true);
  });

  it('treats every job as free without Web Locks', async () => {
    vi.stubGlobal('navigator', {});
    expect(await tab.claimJob('a')).toBe(true);
    expect(await tab.jobsOpenElsewhere()).toEqual(new Set());
  });
});
