import type { ReadResult } from '../lib/audio/extraction';
import { isReadResult } from '../lib/audio/guards';
import { createId } from '../lib/util/id';
import { WorkerClient } from '../lib/workers/client';
import { createMediaWorker } from './media-service';

export interface ExtractionClientOptions {
  startSec: number;
  endSec?: number;
}

/**
 * Main-thread handle to an audio extraction session running in its own media worker.
 * Closing (or cancelling) terminates the worker, which releases its decoder, buffers, and any
 * pending file reads, regardless of what it was doing.
 */
export class ExtractionClient {
  private readonly client: WorkerClient;
  private readonly sessionId: string;
  private closed = false;

  private constructor(client: WorkerClient, sessionId: string) {
    this.client = client;
    this.sessionId = sessionId;
  }

  static async open(
    file: File,
    trackId: number,
    options: ExtractionClientOptions,
    createWorker: () => Worker = createMediaWorker,
  ): Promise<ExtractionClient> {
    const client = new WorkerClient(createWorker());
    const sessionId = createId('extract');
    try {
      await client.request(
        'extract-open',
        { sessionId, file, trackId, startSec: options.startSec, endSec: options.endSec },
        { timeoutMs: 60_000 },
      );
    } catch (error) {
      client.terminate();
      throw error;
    }
    return new ExtractionClient(client, sessionId);
  }

  get isClosed(): boolean {
    return this.closed || this.client.isTerminated;
  }

  /** Reads a window of 16 kHz mono PCM. The returned buffer is transferred, not copied. */
  async read(start: number, length: number, signal?: AbortSignal): Promise<ReadResult> {
    const result = await this.client.request<unknown>(
      'extract-read',
      { sessionId: this.sessionId, start, length },
      { timeoutMs: 10 * 60_000, ...(signal ? { signal } : {}) },
    );
    if (!isReadResult(result)) {
      throw new Error('The media worker returned malformed audio data.');
    }
    return result;
  }

  /** Ends the session and stops its worker. Safe to call more than once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client.terminate('Audio extraction finished.');
  }
}
