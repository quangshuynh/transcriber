import { create } from 'zustand';
import type { ImportErrorInfo } from '../lib/import/types';

/** What went wrong while connecting, and what to do about it. */
export type CompanionProblem = Pick<ImportErrorInfo, 'message' | 'hint'>;

/** Where the connection to the companion stands. */
export type CompanionStatus =
  /** Not connected. Nothing is wrong, and nothing was asked. */
  | { phase: 'idle' }
  /** Looking for it. `asking`: the browser may be waiting for the user's permission. */
  | { phase: 'checking'; asking: boolean }
  /** It runs, but does not know this website yet. */
  | { phase: 'available'; version: string; problem: CompanionProblem | null }
  /** Its window shows a code, which the user has to type in. */
  | {
      phase: 'pairing';
      version: string;
      pairingId: string;
      confirming: boolean;
      problem: CompanionProblem | null;
    }
  | { phase: 'connected'; version: string; ffmpeg: boolean }
  /** Nothing answered. */
  | { phase: 'absent' }
  /** The browser did not let the request through: refused by the user, or never answered. */
  | { phase: 'blocked'; reason: 'denied' | 'unanswered' }
  /** The two versions do not understand each other. */
  | { phase: 'outdated'; version: string; update: 'companion' | 'website' }
  | { phase: 'failed'; problem: CompanionProblem };

export interface CompanionState {
  status: CompanionStatus;
  /** This browser was connected to a companion before, so there is one on this computer. */
  seen: boolean;
}

/** The connection as the interface sees it; services/companion.ts keeps it up to date. */
export const useCompanion = create<CompanionState>()(() => ({
  status: { phase: 'idle' },
  seen: false,
}));

export function isConnected(state: Pick<CompanionState, 'status'>): boolean {
  return state.status.phase === 'connected';
}
