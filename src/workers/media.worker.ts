import { probeMedia } from '../lib/media/probe';
import { serveWorker, type WorkerScopeLike } from '../lib/workers/server';

function requireBlob(payload: unknown): Blob {
  const file = (payload as { file?: unknown } | null)?.file;
  if (!(file instanceof Blob)) throw new TypeError('Expected a file to inspect.');
  return file;
}

serveWorker(self as unknown as WorkerScopeLike, {
  probe: async (payload) => probeMedia(requireBlob(payload)),
});
