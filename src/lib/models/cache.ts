import { modelFileUrl, modelFiles, type DtypeConfig, type ModelPreset } from './registry';

/** The parts of the Cache API used here, so tests can provide an in-memory version. */
export interface CacheLike {
  keys(): Promise<readonly Request[]>;
  match(request: RequestInfo): Promise<Response | undefined>;
  delete(request: RequestInfo): Promise<boolean>;
}

export interface CacheStorageLike {
  open(name: string): Promise<CacheLike>;
}

export interface CachedFile {
  file: string;
  cached: boolean;
  bytes: number;
}

export interface ModelCacheStatus {
  files: CachedFile[];
  /** Bytes of the required files that are already cached. */
  cachedBytes: number;
  /** Bytes of the required files that still need to be downloaded. */
  missingBytes: number;
  complete: boolean;
}

const HUB_PREFIX = 'https://huggingface.co/';

function bytesOf(response: Response | undefined): number {
  const length = Number(response?.headers.get('content-length'));
  return Number.isFinite(length) && length > 0 ? length : 0;
}

/** Checks which files a model needs for these dtypes and which are already cached. */
export async function inspectModelCache(
  cache: CacheLike,
  preset: ModelPreset,
  dtypes: DtypeConfig,
  expectedSizes: Record<string, number>,
): Promise<ModelCacheStatus> {
  const files: CachedFile[] = [];
  let cachedBytes = 0;
  let missingBytes = 0;
  for (const file of modelFiles(preset, dtypes)) {
    const response = await cache.match(modelFileUrl(preset, file));
    const expected = expectedSizes[file] ?? 0;
    if (response) {
      const bytes = bytesOf(response) || expected;
      cachedBytes += bytes;
      files.push({ file, cached: true, bytes });
    } else {
      missingBytes += expected;
      files.push({ file, cached: false, bytes: expected });
    }
  }
  return { files, cachedBytes, missingBytes, complete: files.every((file) => file.cached) };
}

export interface CacheUsage {
  /** Cached bytes per model repository (all revisions and precisions). */
  byRepo: Record<string, number>;
  /** Cached ONNX Runtime files served from this site. */
  runtimeBytes: number;
}

/** Totals cached bytes per model by reading the stored responses' sizes. */
export async function cacheUsage(cache: CacheLike): Promise<CacheUsage> {
  const byRepo: Record<string, number> = {};
  let runtimeBytes = 0;
  for (const request of await cache.keys()) {
    const bytes = bytesOf(await cache.match(request));
    if (request.url.startsWith(HUB_PREFIX)) {
      const [owner, name] = request.url.slice(HUB_PREFIX.length).split('/');
      const repo = `${owner}/${name}`;
      byRepo[repo] = (byRepo[repo] ?? 0) + bytes;
    } else {
      runtimeBytes += bytes;
    }
  }
  return { byRepo, runtimeBytes };
}

/** Removes every cached file of a model repository, including other revisions or precisions. */
export async function deleteModelFiles(cache: CacheLike, repo: string): Promise<number> {
  const prefix = `${HUB_PREFIX}${repo}/`;
  let removed = 0;
  for (const request of await cache.keys()) {
    if (request.url.startsWith(prefix) && (await cache.delete(request))) removed += 1;
  }
  return removed;
}

export interface StorageEstimate {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
}

export interface StorageManagerLike {
  estimate?: () => Promise<{ usage?: number; quota?: number }>;
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

export async function estimateStorage(
  storage: StorageManagerLike | undefined,
): Promise<StorageEstimate> {
  let usage: number | null = null;
  let quota: number | null = null;
  let persisted: boolean | null;
  try {
    const estimate = await storage?.estimate?.();
    usage = typeof estimate?.usage === 'number' ? estimate.usage : null;
    quota = typeof estimate?.quota === 'number' ? estimate.quota : null;
  } catch {
    // Some browsers throw in private windows; the numbers stay unknown.
  }
  try {
    persisted = storage?.persisted ? await storage.persisted() : null;
  } catch {
    persisted = null;
  }
  return { usage, quota, persisted };
}

/**
 * Whether `bytes` more can likely be stored. Unknown quotas are treated as sufficient; the
 * download itself will report a quota error if storing fails.
 */
export function hasRoomFor(estimate: StorageEstimate, bytes: number, margin = 1.1): boolean {
  if (estimate.quota === null || estimate.usage === null) return true;
  return estimate.quota - estimate.usage >= bytes * margin;
}
