import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdJobLock, liveJobIds } from './job-locks';

/** A minimal Web Locks implementation shared like a browser shares locks between tabs. */
function installLocks() {
  const held = new Map<string, Promise<void>>();
  const locks = {
    request: async (
      name: string,
      _options: unknown,
      callback: (lock: unknown) => Promise<void>,
    ) => {
      if (held.has(name)) return callback(null);
      const run = callback({ name });
      held.set(name, run);
      await run;
      held.delete(name);
    },
    query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
  };
  vi.stubGlobal('navigator', { locks });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('job locks', () => {
  it('reports a job as live while its lock is held', async () => {
    installLocks();
    const release = holdJobLock('job-1');
    await Promise.resolve();
    expect(await liveJobIds()).toEqual(new Set(['job-1']));
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await liveJobIds()).toEqual(new Set());
  });

  it('treats every job as not live without Web Locks', async () => {
    vi.stubGlobal('navigator', {});
    const release = holdJobLock('job-1');
    expect(await liveJobIds()).toEqual(new Set());
    release();
  });
});
