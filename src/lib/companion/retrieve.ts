import { getExtension } from '../files/kinds';
import { ImportError, importError } from '../import/errors';
import { cleanFileName, mediaFileName } from '../import/filename';
import {
  retrieveMedia,
  type MediaSink,
  type ResumeInfo,
  type RetrievalHooks,
  type RetrievedMedia,
} from '../import/retrieve';
import type { CompanionProgress, SourceDetails } from '../import/types';
import { redactUrl } from '../import/url';
import { sanitizeDisplayName } from '../text/sanitize';
import {
  CompanionError,
  connectionProblem,
  createCompanionClient,
  type CompanionAccess,
} from './client';
import { describeCompanionFailure } from './errors';
import type { CompanionAudio, CompanionFailure, CompanionImport } from './protocol';

export interface CompanionRequest {
  /** Names the import in the companion too, so asking again finds it again. */
  itemId: string;
  url: string;
  host: string;
  access: CompanionAccess;
  resume: ResumeInfo | null;
  maxBytes: number | null;
}

/** What the companion is doing, and what it calls the recording once it knows. */
export interface CompanionStage extends CompanionProgress {
  title: string | null;
}

export interface CompanionHooks extends RetrievalHooks {
  onStage?: (stage: CompanionStage) => void;
  /** Time between two looks at how far the companion is. */
  pollIntervalMs?: number;
}

const POLL_INTERVAL_MS = 500;
/** Unanswered polls in a row before the companion counts as gone, one second apart. */
const MAX_UNANSWERED = 4;
const UNANSWERED_PAUSE_MS = 1000;
const CLEANUP_TIMEOUT_MS = 3000;

const STAGES: Partial<Record<CompanionImport['state'], CompanionProgress['stage']>> = {
  queued: 'waiting',
  checking: 'checking',
  retrieving: 'retrieving',
  preparing: 'preparing',
};

/** Text from a website, as it may be shown: one line, nothing invisible, not endless. */
function shown(value: string | null | undefined): string | null {
  return value ? sanitizeDisplayName(value, '').slice(0, 300) || null : null;
}

function publicPage(link: string | null | undefined): string | null {
  if (!link || !/^https:\/\//i.test(link)) return null;
  return redactUrl(link).displayUrl || null;
}

function detailsOf(found: CompanionImport, audio: CompanionAudio): SourceDetails {
  const metadata = found.metadata;
  return {
    platform: metadata?.source.kind === 'page' ? shown(metadata.source.name) : null,
    title: shown(metadata?.title),
    creator: shown(metadata?.creator),
    webpageUrl: publicPage(metadata?.webpageUrl),
    durationSeconds: audio.durationSeconds ?? metadata?.durationSeconds ?? null,
    codec: shown(audio.codec),
    preparation: audio.preparation,
  };
}

/** The recording's title as a file name, or the link's own one with the audio's extension. */
function fileNameOf(request: CompanionRequest, title: string | null, extension: string): string {
  const named = title ? cleanFileName(title) : '';
  if (named) return getExtension(named) === extension ? named : `${named}.${extension}`;
  const linked = mediaFileName({
    disposition: null,
    finalUrl: null,
    url: request.url,
    host: request.host,
    container: null,
  });
  const current = getExtension(linked);
  return `${current ? linked.slice(0, -current.length - 1) : linked}.${extension}`;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
    if (signal.aborted) done();
  });
}

/** What a failed transfer means when the other side is the companion instead of a web host. */
function transferFailure(
  error: ImportError,
): Pick<CompanionFailure, 'code' | 'message' | 'retryable'> | null {
  const failure = (code: string) => ({ code, message: error.message, retryable: true });
  if (error.info.status === 401) return failure('not-paired');
  if (error.info.status === 404) return failure('not-found');
  if (error.info.status === 409) return failure('audio-not-ready');
  if (error.info.status !== undefined) return failure('internal');
  return ['network', 'unavailable'].includes(error.code) ? failure('no-answer') : null;
}

/**
 * Retrieves media through the companion: asks it for the recording behind a link, follows its
 * progress, and then downloads the finished audio from it into the sink, the same way as from any
 * other server. A transfer that broke off continues where it stopped, also after a reload,
 * because the companion keeps finished audio for a few hours. Once the audio is stored here, or
 * the import was cancelled or failed for good, the companion is told to delete its copy.
 */
export async function retrieveThroughCompanion(
  request: CompanionRequest,
  sink: MediaSink,
  hooks: CompanionHooks,
): Promise<RetrievedMedia> {
  const { itemId } = request;
  const { signal } = hooks;
  const client = createCompanionClient({
    ...request.access,
    ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
  });

  /** Deletes the companion's copy. If that fails, the companion does so by itself later. */
  const forget = () =>
    client.deleteImport(itemId, { timeoutMs: CLEANUP_TIMEOUT_MS }).catch(() => undefined);

  const finishedImport = async (): Promise<{ found: CompanionImport; audio: CompanionAudio }> => {
    let found = await client.requestImport(itemId, request.url, { signal });
    let unanswered = 0;
    for (;;) {
      if (found.state === 'ready' && found.audio) return { found, audio: found.audio };
      const stage = STAGES[found.state];
      if (!stage) {
        throw found.error
          ? new CompanionError(found.error)
          : connectionProblem('unexpected-answer');
      }
      hooks.onStage?.({
        stage,
        ...found.progress,
        durationSeconds: found.metadata?.durationSeconds ?? null,
        title: shown(found.metadata?.title),
      });
      await pause(hooks.pollIntervalMs ?? POLL_INTERVAL_MS, signal);
      try {
        found = await client.importStatus(itemId, { signal });
        unanswered = 0;
      } catch (error) {
        const failure = error instanceof CompanionError ? error.failure : null;
        if (failure?.code === 'rate-limited') {
          await pause((failure.retryAfterSeconds ?? 1) * 1000, signal);
        } else if (failure?.code === 'no-answer' && ++unanswered < MAX_UNANSWERED) {
          // The computer may be waking up or very busy.
          await pause(UNANSWERED_PAUSE_MS, signal);
        } else {
          throw error;
        }
      }
    }
  };

  try {
    const { found, audio } = await finishedImport();
    const details = detailsOf(found, audio);
    const { url, headers } = client.audio(itemId);
    const media = await retrieveMedia(
      {
        url,
        host: request.host,
        headers,
        filename: fileNameOf(request, details.title, audio.extension),
        allowPrivateNetwork: true,
        resume: request.resume,
        maxBytes: request.maxBytes,
      },
      sink,
      {
        ...hooks,
        onResponse: (metadata, resumedFrom) =>
          hooks.onResponse?.({ ...metadata, details }, resumedFrom),
      },
    );
    await forget();
    return { ...media, metadata: { ...media.metadata, details } };
  } catch (error) {
    if (signal.aborted) {
      await forget();
      throw importError('cancelled');
    }
    const failure =
      error instanceof CompanionError
        ? error.failure
        : error instanceof ImportError
          ? transferFailure(error)
          : null;
    if (!failure) throw error;
    const info = describeCompanionFailure(failure);
    if (!info.retryable) await forget();
    throw new ImportError(info);
  }
}
