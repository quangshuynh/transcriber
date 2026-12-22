import { isRecord } from '../workers/protocol';
import type { Handler } from '../workers/server';
import {
  CompanionError,
  createCompanionClient,
  type CallOptions,
  type CompanionAccess,
  type CompanionClient,
} from './client';
import type { CompanionFailure } from './protocol';

/** A call's result on its way from the worker to the page, where errors would lose their class. */
export type CompanionResult =
  { ok: true; value: unknown } | { ok: false; failure: CompanionFailure };

export function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536;
}

/** Checks the connection details that came with a request; none is fine, wrong ones are not. */
export function parseCompanionAccess(value: unknown): CompanionAccess | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value) || !isPort(value.port) || typeof value.token !== 'string') {
    throw new TypeError('Invalid companion connection.');
  }
  return { port: value.port, token: value.token };
}

type Call = (
  client: CompanionClient,
  payload: Record<string, unknown>,
  options: CallOptions,
) => Promise<unknown>;

/**
 * The import worker's requests for connecting to the companion, one for each step. They run in
 * the worker for the reason explained in client.ts.
 */
export function companionHandlers(doFetch?: typeof fetch): Record<string, Handler> {
  const handle =
    (call: Call): Handler =>
    async (payload, { signal }): Promise<CompanionResult> => {
      if (!isRecord(payload) || !isPort(payload.port)) {
        throw new TypeError('Invalid companion request.');
      }
      const client = createCompanionClient({
        port: payload.port,
        ...(typeof payload.token === 'string' ? { token: payload.token } : {}),
        ...(doFetch ? { fetch: doFetch } : {}),
      });
      const options: CallOptions = {
        signal,
        ...(typeof payload.timeoutMs === 'number' ? { timeoutMs: payload.timeoutMs } : {}),
      };
      try {
        return { ok: true, value: await call(client, payload, options) };
      } catch (error) {
        if (error instanceof CompanionError) return { ok: false, failure: error.failure };
        throw error;
      }
    };
  return {
    'companion-health': handle((client, _payload, options) => client.health(options)),
    'companion-start-pairing': handle((client, _payload, options) => client.startPairing(options)),
    'companion-confirm-pairing': handle((client, { pairingId, code }, options) =>
      client.confirmPairing(String(pairingId), String(code), options),
    ),
    'companion-capabilities': handle((client, _payload, options) => client.capabilities(options)),
    'companion-end-session': handle((client, _payload, options) => client.endSession(options)),
  };
}
