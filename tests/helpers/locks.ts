/**
 * A Web Locks implementation for tests, shared the way a browser shares locks between the tabs
 * of a site. Install `locks` as `navigator.locks` for the tab under test; `holdElsewhere` holds a
 * lock the way another tab would.
 */
export function createLocks() {
  /** Held locks, each with a promise that settles when it is released. */
  const held = new Map<string, Promise<void>>();

  const request = async (
    name: string,
    options: { mode?: string; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: { name: string } | null) => unknown,
  ): Promise<void> => {
    const { signal } = options;
    while (held.has(name)) {
      if (options.ifAvailable) {
        await callback(null);
        return;
      }
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        void held.get(name)?.then(resolve);
      });
    }
    let release: () => void = () => undefined;
    held.set(
      name,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    try {
      await callback({ name });
    } finally {
      held.delete(name);
      release();
    }
  };

  return {
    locks: {
      request,
      query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
    },
    /** Holds a lock as another tab would, until the returned function is called. */
    holdElsewhere(name: string): () => void {
      let release: () => void = () => undefined;
      void request(
        name,
        { mode: 'exclusive' },
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      return () => release();
    },
    isHeld: (name: string) => held.has(name),
  };
}
