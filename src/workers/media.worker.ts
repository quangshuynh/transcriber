import { ExtractionSession } from '../lib/audio/extraction';
import { probeMedia } from '../lib/media/probe';
import { isRecord } from '../lib/workers/protocol';
import { serveWorker, withTransfer, type WorkerScopeLike } from '../lib/workers/server';

function requireBlob(payload: unknown): Blob {
  const file = (payload as { file?: unknown } | null)?.file;
  if (!(file instanceof Blob)) throw new TypeError('Expected a file to inspect.');
  return file;
}

function requireNumber(value: unknown, name: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    throw new TypeError(`Invalid ${name}.`);
  }
  return value;
}

function requireSessionId(payload: unknown): string {
  if (!isRecord(payload) || typeof payload.sessionId !== 'string' || !payload.sessionId) {
    throw new TypeError('Missing extraction session id.');
  }
  return payload.sessionId;
}

const sessions = new Map<string, ExtractionSession>();

function getSession(id: string): ExtractionSession {
  const session = sessions.get(id);
  if (!session) throw new Error('This extraction session has ended.');
  return session;
}

serveWorker(self as unknown as WorkerScopeLike, {
  probe: async (payload) => probeMedia(requireBlob(payload)),

  'extract-open': async (payload) => {
    const sessionId = requireSessionId(payload);
    const record = payload as Record<string, unknown>;
    const file = requireBlob(payload);
    const trackId = requireNumber(record.trackId, 'track id');
    const startSec = requireNumber(record.startSec, 'start time');
    const endSec =
      record.endSec === undefined ? undefined : requireNumber(record.endSec, 'end time');
    sessions.get(sessionId)?.close();
    const session = await ExtractionSession.open(file, trackId, {
      startSec,
      ...(endSec !== undefined ? { endSec } : {}),
    });
    sessions.set(sessionId, session);
    return { sessionId };
  },

  'extract-read': async (payload) => {
    const record = payload as Record<string, unknown>;
    const session = getSession(requireSessionId(payload));
    const start = requireNumber(record.start, 'start sample');
    const length = requireNumber(record.length, 'window length', 1);
    const result = await session.read(Math.floor(start), Math.floor(length));
    return withTransfer(result, [result.pcm.buffer as ArrayBuffer]);
  },

  'extract-close': async (payload) => {
    const sessionId = requireSessionId(payload);
    sessions.get(sessionId)?.close();
    sessions.delete(sessionId);
    return null;
  },
});
