import { createImportHandlers } from '../lib/import/download-handlers';
import { privateDirectory } from '../lib/import/storage';
import { serveWorker, type WorkerScopeLike } from '../lib/workers/server';

// Downloads media from direct links into the origin private file system (see
// download-handlers.ts). Requests go straight from here to the media host; nothing is proxied.
serveWorker(
  self as unknown as WorkerScopeLike,
  createImportHandlers({
    getDirectory: privateDirectory,
    estimate: () => navigator.storage.estimate(),
  }),
);
