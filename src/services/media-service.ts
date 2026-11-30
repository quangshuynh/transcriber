import { isProbeResult } from '../lib/media/guards';
import type { ProbeResult } from '../lib/media/types';
import { WorkerClient } from '../lib/workers/client';

/** Spawns a media worker. Each extraction job gets its own so cancelling can terminate it. */
export function createMediaWorker(): Worker {
  return new Worker(new URL('../workers/media.worker.ts', import.meta.url), {
    type: 'module',
    name: 'transcriber-media',
  });
}

let probeClient: WorkerClient | null = null;

function getProbeClient(): WorkerClient {
  if (!probeClient || probeClient.isTerminated) {
    probeClient = new WorkerClient(createMediaWorker());
  }
  return probeClient;
}

/** Inspects a file in a background worker. The file is passed by reference, not copied. */
export async function probeFile(file: File, signal?: AbortSignal): Promise<ProbeResult> {
  const result = await getProbeClient().request<unknown>(
    'probe',
    { file },
    { timeoutMs: 120_000, ...(signal ? { signal } : {}) },
  );
  if (!isProbeResult(result)) {
    throw new Error('The media worker returned an unexpected inspection result.');
  }
  return result;
}
