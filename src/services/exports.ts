import { buildExportDocument, type ExportDocument } from '../lib/export/document';
import { zipTranscripts, type ExportFile, type ExportOptions } from '../lib/export';
import { getPreset } from '../lib/models/registry';
import type { JobProgress, JobState } from '../state/job';
import type { Settings } from '../state/settings';
import type { QueueItem } from '../state/types';

/** Everything an export is made from. The text still being decoded (`partial`) is not. */
export type ExportSource = Pick<QueueItem, 'name' | 'probe'> & {
  job: Pick<
    JobState,
    | 'segments'
    | 'edits'
    | 'gaps'
    | 'status'
    | 'language'
    | 'task'
    | 'modelId'
    | 'startedAt'
    | 'finishedAt'
  > & { progress: Pick<JobProgress, 'processedSec' | 'totalSec'> };
};

/** The canonical export document for a queue item, from its segments, edits, and gaps. */
export function itemDocument(item: ExportSource, useOriginal = false): ExportDocument {
  const job = item.job;
  const info = item.probe.status === 'ready' ? item.probe.info : null;
  return buildExportDocument({
    sourceName: item.name,
    durationSec: job.progress.totalSec ?? info?.durationSec ?? null,
    language: job.language,
    task: job.task,
    model: job.modelId ? getPreset(job.modelId).name : null,
    createdAt: job.startedAt,
    completedAt: job.finishedAt,
    complete: job.status === 'completed',
    processedSec: job.progress.processedSec,
    segments: job.segments,
    edits: job.edits,
    gaps: job.gaps,
    useOriginal,
  });
}

/** Export options from the user's saved preferences. */
export function exportOptionsFrom(settings: Settings): ExportOptions {
  return {
    markdown: {
      preset: settings.markdownPreset,
      includeMetadata: settings.exportMetadata,
      includeTimestamps: settings.markdownPreset === 'timestamped',
      intervalSec: settings.timestampInterval,
    },
    textTimestamps: settings.textTimestamps,
  };
}

/**
 * Saves a blob through a temporary object URL. Everything stays in the browser: the URL points
 * at memory on this device and is revoked once the download has started.
 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function saveExport(file: ExportFile): void {
  saveBlob(new Blob([file.content], { type: file.mimeType }), file.filename);
}

export function saveZip(files: readonly ExportFile[], filename = 'transcripts.zip'): void {
  const bytes = zipTranscripts(files);
  saveBlob(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), filename);
}

/** Copies text to the clipboard. Resolves false when the browser does not allow it. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
