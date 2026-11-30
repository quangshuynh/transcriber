import { useEffect, useRef, useState } from 'react';
import { announce } from '../lib/announcer';
import { sanitizeDisplayName } from '../lib/text/sanitize';
import { probeFile } from '../services/media-service';
import { useAppStore } from '../state/store';

const MAX_CONCURRENT_PROBES = 2;

/**
 * Inspects newly added files in the background, a couple at a time, and stores the results.
 * Probing reads only container headers, so it is fast even for very large files.
 */
export function useProbeQueue(): void {
  const items = useAppStore((state) => state.items);
  const setProbeResult = useAppStore((state) => state.setProbeResult);
  const inFlight = useRef(new Set<string>());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const pending = items.filter(
      (item) => item.probe.status === 'pending' && item.file && !inFlight.current.has(item.id),
    );
    const slots = MAX_CONCURRENT_PROBES - inFlight.current.size;
    for (const item of pending.slice(0, Math.max(0, slots))) {
      const file = item.file;
      if (!file) continue;
      inFlight.current.add(item.id);
      probeFile(file)
        .then((result) => {
          // The item may have been removed while it was being inspected.
          if (!useAppStore.getState().items.some((current) => current.id === item.id)) return;
          setProbeResult(item.id, result);
          if (!result.ok) {
            announce(`${sanitizeDisplayName(item.name)}: ${result.problem.message}`);
          }
        })
        .catch((error: unknown) => {
          if (!useAppStore.getState().items.some((current) => current.id === item.id)) return;
          setProbeResult(item.id, {
            ok: false,
            problem: {
              code: 'corrupted',
              severity: 'error',
              message: "This file couldn't be inspected.",
              hint: error instanceof Error ? error.message : undefined,
            },
          });
        })
        .finally(() => {
          inFlight.current.delete(item.id);
          // Run the effect again so the next pending file starts.
          setTick((value) => value + 1);
        });
    }
  }, [items, setProbeResult, tick]);
}
