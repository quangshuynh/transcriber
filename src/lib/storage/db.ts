import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { TranscriptGap, TranscriptSegment } from '../transcript/types';
import type { MediaInfo } from '../media/types';
import type { InferenceDevice, ModelId } from '../models/registry';
import type { DevicePreference } from '../models/recommend';
import type {
  ImportErrorInfo,
  ImportProviderId,
  ImportStatus,
  RemoteMediaMetadata,
} from '../import/types';

export const DB_NAME = 'transcriber';
export const DB_VERSION = 3;

/**
 * Where an imported recording came from, as it is kept in the browser. A link with access
 * parameters (a signed link) is never stored: only its shortened form is, and it has to be pasted
 * again to download after a reload.
 */
export interface StoredSource {
  type: 'url';
  provider: ImportProviderId;
  /** The link to download from; null when it had parameters that were removed for display. */
  url: string | null;
  displayUrl: string;
  host: string;
  redacted: boolean;
  metadata: RemoteMediaMetadata | null;
  importedAt: number | null;
  import: {
    status: ImportStatus;
    /** Bytes received when it was saved (the stored file says how much is really there). */
    receivedBytes: number;
    totalBytes: number | null;
    error: ImportErrorInfo | null;
    attempts: number;
    autoTranscribe: boolean;
    storage: 'opfs' | 'memory' | null;
  };
}

/**
 * A link in the queue whose media has not been inspected yet (still to download, downloading, or
 * failed): restored after a reload like the jobs in the queue. Once its media is inspected, the
 * item is stored as a job (with its source) instead.
 */
export interface ImportRecord {
  id: string;
  /** Position in the queue of the tab that has it open. */
  queueIndex: number;
  name: string;
  kind: 'video' | 'audio' | 'unknown';
  /** The job's status: waiting, or failed or cancelled with its import. */
  jobStatus: 'waiting' | 'failed' | 'cancelled';
  source: StoredSource;
  createdAt: number;
  updatedAt: number;
}

/** Identity of the original file, used to check that a reselected file is the same one. */
export interface FileIdentity {
  name: string;
  size: number;
  lastModified: number;
  type: string;
  /** SHA-256 of the first and last megabyte plus the size; null until computed. */
  fingerprint: string | null;
}

export interface StoredJobSettings {
  modelId: ModelId;
  language: string;
  task: 'transcribe' | 'translate';
  wordTimestamps: boolean;
  // The rest of the options a job runs with (absent in records saved by version 1.0).
  device?: DevicePreference;
  initialPrompt?: string;
  conditionOnPreviousText?: boolean;
  detectLanguagePerWindow?: boolean;
}

export type StoredJobStatus =
  /** In the queue, not started yet. */
  | 'waiting'
  /** Written by version 1.0 for a job about to start; read as interrupted. */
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
  /** The options the job runs with; null until it first starts. */
  settings: StoredJobSettings | null;
  status: StoredJobStatus;
  /**
   * Position in the queue of the tab that has the job open, so the queue can be restored in
   * order after a reload; null once the job was taken out of the queue (it stays in History).
   * Absent in records saved by version 1.0.
   */
  queueIndex?: number | null;
  /** Device the model last ran on (absent in records saved by older versions). */
  device?: InferenceDevice | null;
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
  /** Where the media came from, for media imported from a link (absent for local files). */
  source?: StoredSource;
}

export interface SegmentRecord extends TranscriptSegment {
  jobId: string;
}

/** The user's edits to a transcript, kept separately from the model's original text. */
export interface DocumentRecord {
  jobId: string;
  /** Edited text per segment id. */
  edits: Record<string, string>;
  updatedAt: number;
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
  documents: {
    key: string;
    value: DocumentRecord;
  };
  imports: {
    key: string;
    value: ImportRecord;
  };
}

export type Db = IDBPDatabase<TranscriberDb>;

/**
 * Opens the database, creating or upgrading the schema. Each version's changes are applied in
 * order, so a browser that skipped versions still ends up with the current layout.
 */
export function openTranscriberDb(name = DB_NAME, onVersionChange?: () => void): Promise<Db> {
  return openDB<TranscriberDb>(name, DB_VERSION, {
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('byUpdated', 'updatedAt');
        db.createObjectStore('segments', { keyPath: ['jobId', 'start', 'id'] });
      }
      if (oldVersion < 2) {
        // Version 2: transcript edits are stored separately so the original text is kept.
        db.createObjectStore('documents', { keyPath: 'jobId' });
      }
      if (oldVersion < 3) {
        // Version 3: links in the queue whose media has not arrived yet.
        db.createObjectStore('imports', { keyPath: 'id' });
      }
    },
    blocking(_currentVersion, _blockedVersion, event) {
      // Another tab is upgrading the schema: close so it can proceed, and reopen on next use.
      (event.target as IDBDatabase).close();
      onVersionChange?.();
    },
  });
}
