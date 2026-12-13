import type { MediaKind } from '../lib/files/kinds';
import type { RemoteSource } from '../lib/import/types';
import type { MediaInfo, MediaProblem } from '../lib/media/types';
import type { JobState } from './job';

export type ProbeState =
  | { status: 'pending' }
  | { status: 'ready'; info: MediaInfo }
  | { status: 'failed'; problem: MediaProblem; detectedFormat?: string };

/** A file the user added. Processing state is attached to the same record as it progresses. */
export interface QueueItem {
  id: string;
  /** The selected file. Null for recovered jobs until the user selects the original again. */
  file: File | null;
  /** Original (untrusted) file name. Sanitize before display. */
  name: string;
  size: number;
  lastModified: number;
  mimeType: string;
  kind: MediaKind;
  addedAt: number;
  probe: ProbeState;
  /** Audio track chosen for transcription; null until the file has been inspected. */
  selectedTrackId: number | null;
  job: JobState;
  /** Persistent handle, kept only when the user allowed the site to remember file access. */
  fileHandle?: FileSystemFileHandle;
  /** True for jobs restored from browser storage after the page was closed. */
  recovered?: boolean;
  /**
   * Set for media imported from a link: where it came from and how its download went. The file
   * is null until the download has been stored; local files have no source.
   */
  source?: RemoteSource;
}
