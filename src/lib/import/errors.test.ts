import { describe, expect, it } from 'vitest';
import { ImportError, describeImportError, importError, isImportErrorInfo } from './errors';
import { DIRECT_MEDIA_PROVIDER, providerFor } from './providers';
import { createRemoteSource, type ImportErrorCode } from './types';

const ALL_CODES: ImportErrorCode[] = [
  'invalid-url',
  'unsupported-scheme',
  'credentials-in-url',
  'private-network',
  'insecure-url',
  'platform-page',
  'webpage',
  'network',
  'auth-required',
  'access-denied',
  'not-found',
  'expired',
  'unavailable',
  'http-error',
  'redirect-blocked',
  'unsupported-format',
  'empty',
  'interrupted',
  'incomplete',
  'storage-full',
  'storage-unavailable',
  'too-large',
  'changed',
  'cancelled',
  'unknown',
];

describe('import errors', () => {
  it('explains every error code', () => {
    for (const code of ALL_CODES) {
      const info = describeImportError(code, { status: 500 });
      expect(info.code).toBe(code);
      expect(info.message.length).toBeGreaterThan(10);
      expect(isImportErrorInfo(info)).toBe(true);
    }
  });

  it('names the platform of a video page', () => {
    const info = describeImportError('platform-page', {
      platformName: 'YouTube',
      pageLabel: 'YouTube video page',
    });
    expect(`${info.message} ${info.hint}`).toBe(
      'This is a YouTube video page, not a direct media file. Direct YouTube imports are not currently supported. You can upload an authorized local copy instead.',
    );
  });

  it('does not claim to know why a request was blocked', () => {
    const info = describeImportError('network');
    expect(info.message).toContain('may block cross-origin access');
    expect(info.message).not.toMatch(/disable|proxy/i);
    expect(info.hint).not.toMatch(/disable|proxy/i);
  });

  it('includes the HTTP status and byte counts where they help', () => {
    expect(describeImportError('not-found', { status: 404 }).message).toContain('HTTP 404');
    expect(describeImportError('unavailable', { status: 429 }).message).toContain('limiting');
    expect(
      describeImportError('incomplete', { receivedBytes: 1_500_000, totalBytes: 3_000_000 })
        .message,
    ).toBe('The download ended early: 1.5 MB of 3 MB arrived.');
    expect(describeImportError('interrupted', { receivedBytes: 10, resumable: true }).hint).toBe(
      'Retry to continue from where it stopped.',
    );
  });

  it('keeps the code on the error so it survives a worker boundary', () => {
    const error = importError('expired', { status: 410 });
    expect(error).toBeInstanceOf(ImportError);
    expect(error.code).toBe('expired');
    expect(error.info.status).toBe(410);
  });

  it('rejects malformed error records', () => {
    expect(isImportErrorInfo(null)).toBe(false);
    expect(isImportErrorInfo({ code: 'network', message: 'x' })).toBe(false);
    expect(isImportErrorInfo({ code: 'network', message: 'x', retryable: true, status: '1' })).toBe(
      false,
    );
  });
});

describe('import providers', () => {
  it('imports direct links and nothing else', () => {
    expect(providerFor({ kind: 'direct', extension: 'mp4', mediaHint: 'video' })).toBe(
      DIRECT_MEDIA_PROVIDER,
    );
    expect(
      providerFor({
        kind: 'platform-page',
        platform: 'youtube',
        platformName: 'YouTube',
        pageLabel: 'YouTube video page',
      }),
    ).toBeNull();
  });

  it('starts a source waiting to import', () => {
    const source = createRemoteSource(
      {
        url: 'https://example.com/a.mp4?token=secret',
        displayUrl: 'https://example.com/a.mp4',
        host: 'example.com',
        redacted: true,
        classification: { kind: 'direct', extension: 'mp4', mediaHint: 'video' },
        provider: 'direct',
      },
      true,
    );
    expect(source.import.status).toBe('queued');
    expect(source.import.autoTranscribe).toBe(true);
    expect(source.import.receivedBytes).toBe(0);
    expect(source.import.totalBytes).toBeNull();
  });
});
