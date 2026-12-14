import { useMemo } from 'react';
import type { ExportDocument } from '../lib/export/document';
import { itemDocument } from '../services/exports';
import type { RemoteSource } from '../lib/import/types';
import type { QueueItem } from '../state/types';

/**
 * The item's source record, replaced only when something an export shows changes (not on every
 * download progress update, which also produces a new record).
 */
function useStableSource(source: RemoteSource | undefined): RemoteSource | undefined {
  const displayUrl = source?.displayUrl;
  const host = source?.host;
  const redacted = source?.redacted;
  const metadata = source?.metadata;
  const importedAt = source?.importedAt;
  return useMemo(
    () => source,
    // The record is read when one of these changes; its other fields are not exported.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayUrl, host, redacted, metadata, importedAt],
  );
}

/**
 * The export document of an item, rebuilt only when something that is exported changes. While a
 * window is decoded, its unfinished text changes several times a second; rebuilding a long
 * transcript's export for each of those would only repeat the same work.
 */
export function useItemDocument(item: QueueItem, useOriginal: boolean): ExportDocument {
  const { name, probe, job, size } = item;
  // The parts of a link's record that exports show; download progress does not change them.
  const source = useStableSource(item.source);
  const { segments, edits, gaps, status, language, task, modelId, startedAt, finishedAt } = job;
  const { processedSec, totalSec } = job.progress;
  return useMemo(
    () =>
      itemDocument(
        {
          name,
          probe,
          source,
          size,
          job: {
            segments,
            edits,
            gaps,
            status,
            language,
            task,
            modelId,
            startedAt,
            finishedAt,
            progress: { processedSec, totalSec },
          },
        },
        useOriginal,
      ),
    [
      name,
      probe,
      source,
      size,
      segments,
      edits,
      gaps,
      status,
      language,
      task,
      modelId,
      startedAt,
      finishedAt,
      processedSec,
      totalSec,
      useOriginal,
    ],
  );
}
