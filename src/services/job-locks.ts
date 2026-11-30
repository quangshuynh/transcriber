/**
 * A job belongs to the tab that has it in its list. That tab holds a Web Lock for the job from
 * the moment the job is added or reopened until it leaves the list or the tab closes, so other
 * tabs never recover, reopen, run, or delete a job that is open elsewhere: two tabs writing the
 * same transcript would corrupt it. Without Web Locks (very old browsers), tabs cannot
 * coordinate and every job counts as free, as before.
 */

const PREFIX = 'transcriber-job-';

interface LockManagerLike {
  request(
    name: string,
    options: { mode: 'exclusive'; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<void>;
  query(): Promise<{ held?: { name?: string }[] }>;
}

function lockManager(): LockManagerLike | null {
  return (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks ?? null;
}

type Release = () => void;

/** This tab's claims by job id, each resolving to the lock's release, or null if refused. */
const claims = new Map<string, Promise<Release | null>>();
/** Jobs whose lock this tab holds right now. */
const owned = new Set<string>();
/** Jobs in this tab's list when it was last synchronized. */
let listed = new Set<string>();

function requestLock(
  manager: LockManagerLike,
  jobId: string,
  waitMs: number,
): Promise<Release | null> {
  return new Promise((resolve) => {
    let release: Release = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const options =
      waitMs > 0
        ? { mode: 'exclusive' as const, signal: AbortSignal.timeout(waitMs) }
        : { mode: 'exclusive' as const, ifAvailable: true };
    manager
      .request(`${PREFIX}${jobId}`, options, async (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        owned.add(jobId);
        resolve(release);
        await held;
        owned.delete(jobId);
      })
      .catch((error: unknown) => {
        // Gave up waiting for another tab. Any other failure means locks cannot be used here.
        const gaveUp =
          error instanceof DOMException &&
          (error.name === 'TimeoutError' || error.name === 'AbortError');
        resolve(gaveUp ? null : () => undefined);
      });
  });
}

/**
 * Claims a job for this tab; resolves to false if another tab has it open. With `waitMs`, waits
 * up to that long for the other tab to let go: a page that is reloading releases its jobs a
 * moment after the new page starts.
 */
export async function claimJob(jobId: string, waitMs = 0): Promise<boolean> {
  const manager = lockManager();
  if (!manager) return true;
  let claim = claims.get(jobId);
  if (!claim) {
    claim = requestLock(manager, jobId, waitMs);
    claims.set(jobId, claim);
  }
  if (await claim) return true;
  if (claims.get(jobId) === claim) claims.delete(jobId);
  return false;
}

/** Gives up this tab's claim, so other tabs can open the job. */
export function releaseJob(jobId: string): void {
  const claim = claims.get(jobId);
  if (!claim) return;
  claims.delete(jobId);
  void claim.then((release) => release?.());
}

/**
 * Keeps this tab's claims in step with its list: claims every job in it and releases jobs that
 * have left it. Jobs claimed but not listed yet (being recovered or reopened) are left alone.
 */
export function syncJobClaims(ids: Iterable<string>): void {
  const next = new Set(ids);
  for (const id of next) if (!listed.has(id)) void claimJob(id);
  for (const id of listed) if (!next.has(id)) releaseJob(id);
  listed = next;
}

/** Ids of jobs that other tabs have open. */
export async function jobsOpenElsewhere(): Promise<Set<string>> {
  const manager = lockManager();
  if (!manager) return new Set();
  try {
    const { held = [] } = await manager.query();
    const ids = held
      .map((lock) => lock.name ?? '')
      .filter((name) => name.startsWith(PREFIX))
      .map((name) => name.slice(PREFIX.length));
    return new Set(ids.filter((id) => !owned.has(id)));
  } catch {
    return new Set();
  }
}
