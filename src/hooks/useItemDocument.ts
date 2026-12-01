import { useMemo } from 'react';
import type { ExportDocument } from '../lib/export/document';
import { itemDocument } from '../services/exports';
import type { QueueItem } from '../state/types';

/**
 * The export document of an item, rebuilt only when something that is exported changes. While a
 * window is decoded, its unfinished text changes several times a second; rebuilding a long
 * transcript's export for each of those would only repeat the same work.
 */
export function useItemDocument(item: QueueItem, useOriginal: boolean): ExportDocument {
  const { name, probe, job } = item;
  const { segments, edits, gaps, status, language, task, modelId, startedAt, finishedAt } = job;
  const { processedSec, totalSec } = job.progress;
  return useMemo(
    () =>
      itemDocument(
        {
          name,
          probe,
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
