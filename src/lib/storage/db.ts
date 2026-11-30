import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { TranscriptGap, TranscriptSegment } from '../transcript/types';
import type { MediaInfo } from '../media/types';
import type { ModelId } from '../models/registry';

export const DB_NAME = 'transcriber';
export const DB_VERSION = 1;

/** Identity of the original file, used to check that a reselected file is the same one. */
export interface FileIdentity {
  name: string;
  size: number;
  lastModified: number;
  type: string;
  /** SHA-256 of the first and last megabyte plus the size; null until computed. */
  fingerprint: string | null;
}

export type StoredJobStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'interrupted'
  | 'completed'
  | 'incomplete'
  | 'failed'
  | 'cancelled';

export interface JobRecord {
  id: string;
  /** Record layout version, for migrating old records. */
  schemaVersion: 1;
  file: FileIdentity;
  /** Media details captured when the job started, so a recovered job can be shown without the file. */
  media: MediaInfo;
  trackId: number;
  settings: {
    modelId: ModelId;
    language: string;
    task: 'transcribe' | 'translate';
    wordTimestamps: boolean;
  };
  status: StoredJobStatus;
  /** Everything before this media time is transcribed and stored. */
  processedSec: number;
  totalSec: number | null;
  contextTokens: number[];
  detectedLanguage: string | null;
  gaps: TranscriptGap[];
  silentRanges: [number, number][];
  windowsDone: number;
  activeMs: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  /** Persistent handle to the file (File System Access API), only when the user allowed it. */
  fileHandle?: FileSystemFileHandle;
}

export interface SegmentRecord extends TranscriptSegment {
  jobId: string;
}

export interface TranscriberDb extends DBSchema {
  jobs: {
    key: string;
    value: JobRecord;
    indexes: { byUpdated: number };
  };
  segments: {
    /** [jobId, start, id]: a key range over one job returns its segments in time order. */
    key: [string, number, string];
    value: SegmentRecord;
  };
}

export type Db = IDBPDatabase<TranscriberDb>;

/**
 * Opens the database, creating or upgrading the schema. Each version's changes are applied in
 * order, so a browser that skipped versions still ends up with the current layout.
 */
export function openTranscriberDb(name = DB_NAME): Promise<Db> {
  return openDB<TranscriberDb>(name, DB_VERSION, {
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('byUpdated', 'updatedAt');
        db.createObjectStore('segments', { keyPath: ['jobId', 'start', 'id'] });
      }
    },
    blocking() {
      // Another tab is upgrading the schema; this connection must close so it can proceed.
    },
  });
}
