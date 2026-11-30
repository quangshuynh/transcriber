/**
 * Marks running jobs as live across tabs with the Web Locks API. A tab that opens while another
 * tab is transcribing must not mistake that job for an interrupted one: offering to resume or
 * discard it would let two tabs write the same transcript. Without Web Locks (very old browsers),
 * every unfinished job is treated as interrupted, as before.
 */

const PREFIX = 'transcriber-job-';

interface LockManagerLike {
  request(
    name: string,
    options: { mode: 'exclusive'; ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>;
  query(): Promise<{ held?: { name?: string }[] }>;
}

function locks(): LockManagerLike | null {
  const manager = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return manager ?? null;
}

/** Holds the job's lock until the returned function is called. */
export function holdJobLock(jobId: string): () => void {
  const manager = locks();
  if (!manager) return () => undefined;
  let release: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    release = resolve;
  });
  void manager
    .request(`${PREFIX}${jobId}`, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
      if (lock) await finished;
    })
    .catch(() => undefined);
  return () => release();
}

/** Ids of jobs that are running right now, in this tab or another one. */
export async function liveJobIds(): Promise<Set<string>> {
  const manager = locks();
  if (!manager) return new Set();
  try {
    const { held = [] } = await manager.query();
    return new Set(
      held
        .map((lock) => lock.name ?? '')
        .filter((name) => name.startsWith(PREFIX))
        .map((name) => name.slice(PREFIX.length)),
    );
  } catch {
    return new Set();
  }
}
