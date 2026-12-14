import { describe, expect, it } from 'vitest';
import { checkMediaUrl } from '../import/url';
import { createRemoteSource } from '../import/types';
import { itemOrigin } from '../../services/exports';
import { buildExportDocument, type DocumentInput, type ExportOrigin } from './document';
import { exportTranscript, markdownPreset, type ExportFormat } from './index';
import { markdownUrl } from './markdown';
import { parseMarkdownPreview } from './preview';

function origin(url: string, overrides: Partial<ExportOrigin> = {}): ExportOrigin {
  const check = checkMediaUrl(url, { allowPrivateNetwork: false, pageProtocol: 'https:' });
  if (!check.ok) throw new Error(check.error.message);
  const source = createRemoteSource(check.descriptor, false);
  return {
    ...itemOrigin({
      source: {
        ...source,
        importedAt: Date.UTC(2026, 11, 13, 9, 30),
        metadata: {
          filename: 'recording.mp4',
          contentType: 'video/mp4',
          totalBytes: 52_428_800,
          lastModified: null,
          finalDisplayUrl: null,
          container: 'mp4',
        },
      },
      size: 52_428_800,
    })!,
    ...overrides,
  };
}

function doc(overrides: Partial<DocumentInput> = {}) {
  return buildExportDocument({
    sourceName: 'Example Recording.mp4',
    durationSec: 5076,
    language: 'en',
    model: 'Whisper Base',
    createdAt: 0,
    completedAt: 1,
    complete: true,
    processedSec: 5076,
    segments: [{ id: 'a', start: 0, end: 4, text: 'Hello and welcome.' }],
    edits: {},
    gaps: [],
    ...overrides,
  });
}

const OPTIONS = { markdown: markdownPreset('timestamped'), textTimestamps: false };

describe('source links in exports', () => {
  it('names the link an imported recording came from', () => {
    const file = exportTranscript(
      doc({ origin: origin('https://example.com/recording.mp4') }),
      'md',
      OPTIONS,
    );
    expect(file.content).toBe(
      [
        '# Example Recording',
        '',
        '- Source: https://example.com/recording.mp4',
        '- Duration: 01:24:36',
        '- Language: English',
        '',
        '## Transcript',
        '',
        '[00:00:00]',
        'Hello and welcome.',
        '',
      ].join('\n'),
    );
  });

  it('never exports credentials, access tokens or signatures', () => {
    const signed = origin(
      'https://bucket.s3.amazonaws.com/talks/recording.mp4?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123&part=2',
    );
    const document = doc({ origin: signed });
    for (const format of ['md', 'txt', 'json', 'srt', 'vtt'] as ExportFormat[]) {
      const content = exportTranscript(document, format, OPTIONS).content;
      expect(content).not.toContain('deadbeef');
      expect(content).not.toContain('AKIA123');
      expect(content).not.toContain('Signature');
    }
    // What is left of the link keeps its ordinary parameters.
    expect(exportTranscript(document, 'md', OPTIONS).content).toContain(
      '- Source: https://bucket.s3.amazonaws.com/talks/recording.mp4?part=2',
    );
  });

  it('names the file instead when links are turned off', () => {
    const document = doc({ origin: origin('https://example.com/recording.mp4') });
    const off = { ...OPTIONS, includeSourceUrl: false };
    expect(exportTranscript(document, 'md', off).content).toContain(
      '- Source: Example Recording.mp4',
    );
    expect(exportTranscript(document, 'txt', off).content).toContain(
      'Source: Example Recording.mp4',
    );
    const json = JSON.parse(exportTranscript(document, 'json', off).content);
    expect(json.source).toMatchObject({ type: 'url', name: 'Example Recording.mp4' });
    expect(json.source).not.toHaveProperty('url');
    expect(json.source).not.toHaveProperty('host');
    expect(JSON.stringify(json)).not.toContain('example.com');
  });

  it('writes the link in plain text and describes the import in JSON', () => {
    const document = doc({
      origin: origin('https://example.com/recording.mp4', {
        finalUrl: 'https://cdn.example.net/files/recording.mp4',
      }),
    });
    expect(exportTranscript(document, 'txt', OPTIONS).content).toMatch(
      /^Source: https:\/\/example\.com\/recording\.mp4\n/,
    );
    const json = JSON.parse(exportTranscript(document, 'json', OPTIONS).content);
    expect(json.source).toEqual({
      name: 'Example Recording.mp4',
      durationSec: 5076,
      type: 'url',
      url: 'https://example.com/recording.mp4',
      host: 'example.com',
      urlRedacted: false,
      finalUrl: 'https://cdn.example.net/files/recording.mp4',
      contentType: 'video/mp4',
      sizeBytes: 52_428_800,
      container: 'mp4',
      importedAt: '2026-12-13T09:30:00.000Z',
    });
  });

  it('describes a local file as a file, as before', () => {
    const json = JSON.parse(exportTranscript(doc(), 'json', OPTIONS).content);
    expect(json.source).toEqual({ name: 'Example Recording.mp4', durationSec: 5076, type: 'file' });
    expect(exportTranscript(doc(), 'md', OPTIONS).content).toContain(
      '- Source: Example Recording.mp4',
    );
  });

  it('writes links Markdown would misread as autolinks', () => {
    expect(markdownUrl('https://example.com/a/b.mp4?x=1&y=2')).toBe(
      'https://example.com/a/b.mp4?x=1&y=2',
    );
    expect(markdownUrl('https://example.com/_private_/a*b*.mp4')).toBe(
      '<https://example.com/_private_/a*b*.mp4>',
    );
    expect(markdownUrl('https://example.com/a.mp4?q=1&copy;')).toBe(
      '<https://example.com/a.mp4?q=1&copy;>',
    );
    expect(markdownUrl('https://example.com/$5~off$.mp3')).toBe(
      '<https://example.com/$5~off$.mp3>',
    );
  });

  it('shows an autolinked source without its brackets in the preview', () => {
    const markdown = exportTranscript(
      doc({ origin: origin('https://example.com/my_talk_(final).mp4') }),
      'md',
      OPTIONS,
    ).content;
    expect(markdown).toContain('- Source: <https://example.com/my_talk_(final).mp4>');
    const list = parseMarkdownPreview(markdown).find((block) => block.kind === 'list');
    expect(list).toEqual({
      kind: 'list',
      items: [
        'Source: https://example.com/my_talk_(final).mp4',
        'Duration: 01:24:36',
        'Language: English',
      ],
    });
  });
});
