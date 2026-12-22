import type { Locator, Page } from '@playwright/test';

/* What importing a long recording costs: the memory it keeps, and what it stores. */

interface HeapUsage {
  usedSize: number;
  embedderHeapUsedSize?: number;
  backingStorageSize?: number;
}

/** Memory in use: the JavaScript heap, the embedder's heap, and array buffer contents. */
function memoryInUse(usage: HeapUsage): number {
  return usage.usedSize + (usage.embedderHeapUsedSize ?? 0) + (usage.backingStorageSize ?? 0);
}

/**
 * Reads the memory retained by the page and by the import worker through DevTools, each time
 * after a garbage collection, so garbage that is merely waiting to be collected does not count.
 * Workers are attached as they start, and asked through the page's session.
 */
export async function memoryProbe(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const workers = new Map<string, string>();
  const replies = new Map<number, (message: { result?: HeapUsage }) => void>();
  let nextId = 1;
  cdp.on('Target.attachedToTarget', (event: { sessionId: string; targetInfo: { url: string } }) =>
    workers.set(event.sessionId, event.targetInfo.url),
  );
  cdp.on('Target.receivedMessageFromTarget', (event: { message: string }) => {
    const message = JSON.parse(event.message) as { id?: number; result?: HeapUsage };
    if (message.id === undefined) return;
    replies.get(message.id)?.(message);
    replies.delete(message.id);
  });
  await cdp.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: false,
  });
  await cdp.send('HeapProfiler.enable');
  /** Sends a DevTools command to a worker and waits for its answer. */
  const inWorker = async (sessionId: string, method: string) => {
    const id = nextId++;
    const reply = new Promise<{ result?: HeapUsage }>((resolve) => replies.set(id, resolve));
    await cdp.send('Target.sendMessageToTarget', {
      sessionId,
      message: JSON.stringify({ id, method }),
    });
    return reply;
  };
  return {
    page: async () => {
      await cdp.send('HeapProfiler.collectGarbage');
      return memoryInUse((await cdp.send('Runtime.getHeapUsage')) as HeapUsage);
    },
    /** Null until the import worker has started. */
    importWorker: async (): Promise<number | null> => {
      const sessionId = [...workers].find(([, url]) => /import\.worker/.test(url))?.[0];
      if (!sessionId) return null;
      await inWorker(sessionId, 'HeapProfiler.collectGarbage');
      const message = await inWorker(sessionId, 'Runtime.getHeapUsage');
      return message.result ? memoryInUse(message.result) : null;
    },
  };
}

type MemoryProbe = Awaited<ReturnType<typeof memoryProbe>>;

/** Samples the memory in use while a row imports, until that has finished or failed. */
export async function watchImport(row: Locator, memory: MemoryProbe, timeoutMs = 120_000) {
  const started = Date.now();
  let pagePeak = 0;
  let workerPeak = 0;
  let workerSamples = 0;
  while (Date.now() - started < timeoutMs) {
    pagePeak = Math.max(pagePeak, await memory.page());
    const worker = await memory.importWorker();
    if (worker !== null) {
      workerPeak = Math.max(workerPeak, worker);
      workerSamples += 1;
    }
    const status = await row.getAttribute('data-import-status');
    if (status === 'ready' || status === 'failed') break;
    await row.page().waitForTimeout(100);
  }
  return { pagePeak, workerPeak, workerSamples };
}

/** The sizes of the imported files in the browser's private file system. */
export async function storedImports(page: Page): Promise<number[]> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle('transcriber-imports');
    const sizes: number[] = [];
    for await (const handle of (
      folder as unknown as { values(): AsyncIterable<FileSystemFileHandle> }
    ).values()) {
      sizes.push((await handle.getFile()).size);
    }
    return sizes;
  });
}
