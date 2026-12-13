import { vi } from 'vitest';

/**
 * A fake `fetch` for download tests: replies are scripted in order, and response bodies behave
 * like network streams (chunked, abortable, able to drop or stall mid-way).
 */

export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  chunks?: Uint8Array[];
  /** The address the response came from after redirects. */
  redirectedTo?: string;
  /** Errors the body after this many chunks, like a dropped connection. */
  failAfter?: number;
  /** Stops sending after the chunks without ending the body. */
  hang?: boolean;
  onCancel?: () => void;
}

export function chunked(bytes: Uint8Array, size = 16 * 1024): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < bytes.byteLength; at += size) chunks.push(bytes.slice(at, at + size));
  return chunks;
}

/** A response whose body behaves like a network stream: aborting the request errors it. */
export function respond(reply: Reply, signal: AbortSignal | null | undefined): Response {
  const chunks = reply.chunks ?? [];
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => {
        try {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'));
        } catch {
          // Already closed.
        }
      });
    },
    pull(controller) {
      if (reply.failAfter !== undefined && index >= reply.failAfter) {
        controller.error(new TypeError('network error'));
        return;
      }
      const chunk = chunks[index];
      if (chunk) {
        index++;
        controller.enqueue(chunk);
        return;
      }
      if (reply.hang) return new Promise<void>(() => undefined);
      controller.close();
    },
    cancel() {
      reply.onCancel?.();
    },
  });
  const response = new Response(stream, { status: reply.status ?? 200, headers: reply.headers });
  if (reply.redirectedTo) {
    Object.defineProperty(response, 'redirected', { value: true });
    Object.defineProperty(response, 'url', { value: reply.redirectedTo });
  }
  return response;
}

export type Step = Reply | Error;

/** A fake server answering requests in order, recording what was asked. */
export function fakeServer(...steps: Step[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    const step = steps.shift();
    if (!step) throw new Error('Unexpected request');
    if (step instanceof Error) throw step;
    return respond(step, init?.signal);
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    /** Adds replies for later requests. */
    queue: (...more: Step[]) => steps.push(...more),
  };
}

export function mediaReply(bytes: Uint8Array, headers: Record<string, string> = {}): Reply {
  return {
    headers: {
      'content-type': 'video/mp4',
      'content-length': String(bytes.byteLength),
      ...headers,
    },
    chunks: chunked(bytes),
  };
}
