import type { MediaKind } from '../lib/files/kinds';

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
}
