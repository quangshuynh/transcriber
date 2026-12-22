import { useEffect, useRef } from 'react';
import { companion } from '../services/companion';
import { isConnected, useCompanion } from '../state/companion';
import { useAppStore } from '../state/store';

/** How often a connection is checked while it is on screen. */
const RECHECK_MS = 30_000;

/**
 * Keeps what is shown about the companion true while links are being imported (`active`): it is
 * looked for when the tab opens, when the port changes, and when the user comes back to the page,
 * for example after starting it. This never makes the browser ask for permission; see
 * CompanionService.detect.
 */
export function useCompanionDetection(active: boolean): void {
  const port = useAppStore((state) => state.settings.companionPort);
  const knownPort = useRef(port);

  useEffect(() => {
    if (knownPort.current !== port) {
      knownPort.current = port;
      companion.portChanged();
    }
    if (!active) return undefined;
    const look = () => {
      if (document.visibilityState === 'visible') void companion.detect();
    };
    look();
    window.addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    const timer = setInterval(() => {
      if (isConnected(useCompanion.getState())) look();
    }, RECHECK_MS);
    return () => {
      window.removeEventListener('focus', look);
      document.removeEventListener('visibilitychange', look);
      clearInterval(timer);
    };
  }, [active, port]);
}
