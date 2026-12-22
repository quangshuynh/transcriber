import { describe, expect, it, vi } from 'vitest';
import { FAKE_CODE, fakeCompanion } from '../../../tests/helpers/fake-companion';
import { fakeServer } from '../../../tests/helpers/fake-fetch';
import { CompanionError, createCompanionClient } from './client';
import { DEFAULT_COMPANION_PORT } from './protocol';

const port = DEFAULT_COMPANION_PORT;

async function failureOf(call: Promise<unknown>) {
  const error = await call.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(CompanionError);
  return (error as CompanionError).failure;
}

describe('companion client', () => {
  it('pairs with the code from the companion and uses the session it gets', async () => {
    const companion = fakeCompanion();
    const client = createCompanionClient({ port, fetch: companion.fetch });
    expect((await client.health()).version).toBe('2.1.0');
    const { pairingId } = await client.startPairing();
    const { token } = await client.confirmPairing(pairingId, FAKE_CODE);

    const paired = createCompanionClient({ port, token, fetch: companion.fetch });
    expect((await paired.capabilities()).ytDlp.available).toBe(true);
    await paired.endSession();
    expect((await failureOf(paired.capabilities())).code).toBe('not-paired');
    expect(companion.routes()).toEqual([
      'GET /health',
      'POST /v1/pairing',
      'POST /v1/pairing/confirm',
      'GET /v1/capabilities',
      'DELETE /v1/session',
      'GET /v1/capabilities',
    ]);
  });

  it('sends requests the browser and the companion both accept, and nothing more', async () => {
    const server = fakeServer({ status: 500 }, { status: 500 });
    const client = createCompanionClient({ port, token: 'secret-token', fetch: server.fetch });
    await failureOf(client.requestImport('item_1', 'https://media.example.com/talk.mp3'));
    await failureOf(client.health());

    const [put, get] = server.calls;
    expect(put?.url).toBe('http://127.0.0.1:28726/v1/imports/item_1');
    expect(put?.init).toMatchObject({
      method: 'PUT',
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: '{"url":"https://media.example.com/talk.mp3"}',
    });
    expect(get?.init.body).toBeUndefined();
    expect(get?.init.headers).toEqual({ Authorization: 'Bearer secret-token' });
  });

  it('keeps ids inside the path', () => {
    const client = createCompanionClient({ port, token: 'secret-token' });
    expect(client.audio('../../health?x')).toEqual({
      url: 'http://127.0.0.1:28726/v1/imports/..%2F..%2Fhealth%3Fx/audio',
      headers: { Authorization: 'Bearer secret-token' },
    });
  });

  it('passes on why the companion refused', async () => {
    const companion = fakeCompanion();
    const client = createCompanionClient({ port, fetch: companion.fetch });
    const { pairingId } = await client.startPairing();
    expect(await failureOf(client.confirmPairing(pairingId, 'WRON-GONE'))).toMatchObject({
      code: 'pairing-code-wrong',
      attemptsLeft: 4,
    });
    companion.refuseNext(/^GET/, 429, 'rate-limited', { retryAfterSeconds: 7 });
    expect(await failureOf(client.health())).toMatchObject({
      code: 'rate-limited',
      retryAfterSeconds: 7,
    });
  });

  it('tells a missing companion from another program on its port', async () => {
    const answers = [
      { headers: { 'content-type': 'text/html' }, chunks: [new TextEncoder().encode('<html>')] },
      { chunks: [new TextEncoder().encode('{"hello":"world"}')] },
      { status: 404, chunks: [new TextEncoder().encode('Not found')] },
    ];
    const server = fakeServer(new TypeError('Failed to fetch'), ...answers);
    const client = createCompanionClient({ port, fetch: server.fetch });
    expect((await failureOf(client.health())).code).toBe('no-answer');
    for (const _ of answers) {
      expect((await failureOf(client.health())).code).toBe('unexpected-answer');
    }
  });

  it('does not read an answer that goes on and on', async () => {
    const onCancel = vi.fn();
    const chunks = Array.from({ length: 100 }, () => new Uint8Array(64 * 1024).fill(0x20));
    const server = fakeServer({ chunks, hang: true, onCancel });
    const client = createCompanionClient({ port, fetch: server.fetch });
    expect((await failureOf(client.health())).code).toBe('unexpected-answer');
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('gives up after a while, or as soon as it is told to', async () => {
    const companion = fakeCompanion();
    companion.hold();
    const client = createCompanionClient({ port, fetch: companion.fetch });
    vi.useFakeTimers();
    try {
      const slow = failureOf(client.health({ timeoutMs: 2000 }));
      await vi.advanceTimersByTimeAsync(2000);
      expect((await slow).code).toBe('no-answer');

      const controller = new AbortController();
      const stopped = failureOf(client.health({ signal: controller.signal }));
      controller.abort();
      expect((await stopped).code).toBe('cancelled');
      expect((await failureOf(client.health({ signal: controller.signal }))).code).toBe(
        'cancelled',
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
