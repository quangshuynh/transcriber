import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { TranscriptSegment } from '../transcript/types';
import { buildExportDocument, paragraphs, timeBlocks, type DocumentInput } from './document';
import {
  escapeMarkdownBlock,
  escapeMarkdownInline,
  escapeVttText,
  sanitizeSrtText,
} from './escape';
import { baseName, outputFileName, safeFileStem, uniqueNames } from './filename';
import { exportTranscript, markdownPreset, toPlainText, zipTranscripts } from './index';
import { markdownPreset as preset, toMarkdown } from './markdown';
import { parseMarkdownPreview, previewExcerpt, unescapeMarkdown } from './preview';
import { buildCues, toSrt, toVtt, wrapLines } from './subtitles';

const SEGMENTS: TranscriptSegment[] = [
  { id: 'a', start: 0, end: 6, text: "Welcome to today's video." },
  { id: 'b', start: 6, end: 14, text: "We're going to discuss three things." },
  { id: 'c', start: 15.2, end: 22, text: 'The first thing you need to understand is timing.' },
  { id: 'd', start: 40, end: 44, text: 'Questions? Let us know.' },
];

function doc(overrides: Partial<DocumentInput> = {}) {
  return buildExportDocument({
    sourceName: 'my-video.mp4',
    durationSec: 5076,
    language: 'en',
    model: 'Whisper Base',
    createdAt: 0,
    completedAt: 1,
    complete: true,
    processedSec: 5076,
    segments: SEGMENTS,
    edits: {},
    gaps: [],
    ...overrides,
  });
}

const OPTIONS = { markdown: markdownPreset('timestamped'), textTimestamps: false };

describe('Markdown export', () => {
  it('matches the timestamped layout', () => {
    const markdown = toMarkdown(doc(), { ...preset('timestamped'), intervalSec: 15 });
    expect(markdown).toBe(
      [
        '# my-video',
        '',
        '- Source: my-video.mp4',
        '- Duration: 01:24:36',
        '- Language: English',
        '',
        '## Transcript',
        '',
        '[00:00:00]',
        "Welcome to today's video. We're going to discuss three things.",
        '',
        '[00:00:15]',
        'The first thing you need to understand is timing.',
        '',
        '[00:00:40]',
        'Questions? Let us know.',
        '',
      ].join('\n'),
    );
  });

  it('writes clean paragraphs without timestamps, split at pauses', () => {
    const markdown = toMarkdown(doc(), preset('clean'));
    expect(markdown).not.toMatch(/\[\d\d:/);
    expect(markdown).toContain('## Transcript');
    // The 18 s pause before "Questions?" starts a new paragraph.
    expect(markdown).toContain('timing.\n\nQuestions?');
  });

  it('writes only the spoken text for the minimal preset', () => {
    const markdown = toMarkdown(doc(), preset('minimal'));
    expect(markdown.startsWith("Welcome to today's video.")).toBe(true);
    expect(markdown).not.toContain('#');
    expect(markdown).not.toContain('Source:');
  });

  it('puts a timestamp on every segment with interval 0', () => {
    const markdown = toMarkdown(doc(), { ...preset('timestamped'), intervalSec: 0 });
    expect(markdown.match(/^\[\d\d:\d\d:\d\d\]$/gm)).toHaveLength(4);
  });

  it('escapes Markdown syntax in transcript text and file names', () => {
    const markdown = toMarkdown(
      doc({
        sourceName: '# *notes* [draft].mp4',
        segments: [
          {
            id: 'x',
            start: 0,
            end: 1,
            text: '- 1. <script>alert(1)</script> *bold* `code` [x](y) &amp;',
          },
        ],
      }),
      preset('timestamped'),
    );
    expect(markdown).toContain('# \\# \\*notes\\* \\[draft\\]');
    expect(markdown).toContain(
      '\\- 1. \\<script\\>alert(1)\\</script\\> \\*bold\\* \\`code\\` \\[x\\](y) \\&amp;',
    );
    expect(markdown).not.toContain('<script>');
  });

  it('labels partial transcripts and marks the parts that are missing', () => {
    const markdown = toMarkdown(
      doc({
        complete: false,
        processedSec: 44,
        gaps: [{ start: 22, end: 40, kind: 'failed', reason: 'model error' }],
      }),
      preset('timestamped'),
    );
    expect(markdown).toContain(
      '- Status: Partial, transcribed up to 00:00:44 of 01:24:36; 1 part could not be transcribed',
    );
    expect(markdown).toContain('*\\[Not transcribed: 00:00:22–00:00:40\\]*');
    // The note sits between the text before and after the gap.
    expect(markdown.indexOf('timing.')).toBeLessThan(markdown.indexOf('Not transcribed'));
    expect(markdown.indexOf('Not transcribed')).toBeLessThan(markdown.indexOf('Questions?'));
  });

  it('preserves multilingual and Unicode text exactly', () => {
    const texts = ['Grüße aus Köln.', '東京は晴れです。', 'مرحبا بالعالم', 'Ça va? 👋🏽'];
    const markdown = toMarkdown(
      doc({
        language: null,
        segments: texts.map((text, index) => ({
          id: `${index}`,
          start: index * 10,
          end: index * 10 + 2,
          text,
        })),
      }),
      { ...preset('timestamped'), intervalSec: 0 },
    );
    for (const text of texts) expect(markdown).toContain(text);
  });

  it('joins Japanese and Chinese text without inserting spaces', () => {
    const markdown = toMarkdown(
      doc({
        language: 'ja',
        segments: [
          { id: '1', start: 0, end: 1, text: '今日は' },
          { id: '2', start: 1, end: 2, text: 'いい天気です。' },
        ],
      }),
      preset('minimal'),
    );
    expect(markdown.trim()).toBe('今日はいい天気です。');
  });

  it('uses edited text by default and the original on request', () => {
    const edits = { b: 'We will cover three topics.' };
    expect(toMarkdown(doc({ edits }), preset('minimal'))).toContain('We will cover three topics.');
    expect(toMarkdown(doc({ edits, useOriginal: true }), preset('minimal'))).toContain(
      "We're going to discuss three things.",
    );
  });
});

describe('subtitle export', () => {
  it('writes valid SubRip cues', () => {
    const srt = toSrt(doc());
    expect(srt.startsWith('1\n00:00:00,000 --> 00:00:06,000\nWelcome to')).toBe(true);
    expect(srt).toMatch(/\n4\n00:00:40,000 --> 00:00:44,000\nQuestions\? Let us know\.\n$/);
  });

  it('writes valid WebVTT with escaped text', () => {
    const vtt = toVtt(doc({ segments: [{ id: 'x', start: 1, end: 2, text: 'A <b> & B --> C' }] }));
    expect(vtt).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA &lt;b&gt; &amp; B --&#62; C\n');
  });

  it('notes partial transcripts in WebVTT', () => {
    expect(toVtt(doc({ complete: false }))).toContain('NOTE\nPartial transcript');
  });

  it('splits long segments into two-line cues without losing words', () => {
    const long = 'word '.repeat(60).trim();
    const cues = buildCues(doc({ segments: [{ id: 'l', start: 0, end: 30, text: long }] }));
    expect(cues.length).toBeGreaterThan(1);
    for (const cue of cues) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      for (const line of cue.lines) expect(line.length).toBeLessThanOrEqual(42);
    }
    expect(cues.flatMap((cue) => cue.lines).join(' ')).toBe(long);
    expect(cues[0]?.start).toBe(0);
    expect(cues.at(-1)?.end).toBeCloseTo(30, 6);
    for (let i = 1; i < cues.length; i++)
      expect(cues[i]!.start).toBeGreaterThanOrEqual(cues[i - 1]!.end);
  });

  it('uses word timings to time split cues when available', () => {
    const words = Array.from({ length: 30 }, (_, index) => ({
      text: ` w${index}`,
      start: index,
      end: index + 1,
    }));
    const cues = buildCues(
      doc({
        segments: [
          {
            id: 'w',
            start: 0,
            end: 30,
            text: words.map((word) => word.text.trim()).join(' '),
            words,
          },
        ],
      }),
    );
    expect(cues.length).toBeGreaterThan(1);
    // The first cue ends exactly when its last word ends.
    const firstCueWords = cues[0]!.lines.join(' ').split(' ').length;
    expect(cues[0]!.end).toBe(firstCueWords);
  });

  it('wraps unspaced scripts by character', () => {
    const lines = wrapLines('あ'.repeat(100), 42, true);
    expect(lines.every((line) => Array.from(line).length <= 42)).toBe(true);
    expect(lines.join('')).toBe('あ'.repeat(100));
  });
});

describe('other formats', () => {
  it('exports plain text with optional timestamps', () => {
    const text = toPlainText(doc(), true);
    expect(text).toContain('Source: my-video.mp4');
    expect(text).toContain("[00:00:00] Welcome to today's video.");
  });

  it('exports structured JSON from the same data', () => {
    const file = exportTranscript(doc({ edits: { a: 'Hello.' } }), 'json', OPTIONS);
    const parsed = JSON.parse(file.content);
    expect(parsed).toMatchObject({ format: 'transcriber-transcript', version: 1, complete: true });
    expect(parsed.segments[0]).toMatchObject({
      text: 'Hello.',
      edited: true,
      originalText: "Welcome to today's video.",
    });
    expect(parsed.segments).toHaveLength(4);
  });

  it('names files after the source, marking partial transcripts', () => {
    expect(exportTranscript(doc(), 'md', OPTIONS).filename).toBe('my-video.md');
    expect(exportTranscript(doc({ complete: false }), 'srt', OPTIONS).filename).toBe(
      'my-video (partial).srt',
    );
  });

  it('packs several transcripts into a ZIP with unique names', () => {
    const files = [
      exportTranscript(doc(), 'md', OPTIONS),
      exportTranscript(doc(), 'md', OPTIONS),
      exportTranscript(doc({ sourceName: 'other.mov' }), 'md', OPTIONS),
    ];
    const entries = unzipSync(zipTranscripts(files));
    expect(Object.keys(entries).sort()).toEqual(['my-video (2).md', 'my-video.md', 'other.md']);
    expect(strFromU8(entries['other.md']!)).toContain('# other');
  });
});

describe('file names', () => {
  it('keeps the original name, including non-Latin characters', () => {
    expect(outputFileName('my-video.mp4', 'md')).toBe('my-video.md');
    expect(outputFileName('Интервью 2026.mkv', 'md')).toBe('Интервью 2026.md');
    expect(outputFileName('lecture.part1.webm', 'txt')).toBe('lecture.part1.txt');
    expect(baseName('C:\\videos\\clip.mov')).toBe('clip');
  });

  it('removes characters that are invalid in file names', () => {
    expect(safeFileStem('a<b>:c"d|e?f*.mp4')).toBe('a_b__c_d_e_f_');
    expect(safeFileStem('..hidden..mp4')).toBe('hidden');
    expect(safeFileStem('\u202Egpj.mp4')).toBe('gpj');
    expect(safeFileStem('CON.mp4')).toBe('CON_');
    expect(safeFileStem('   .mp4')).toBe('transcript');
    expect(Array.from(safeFileStem(`${'é'.repeat(400)}.mp4`)).length).toBe(150);
  });

  it('finds a free archive name even when the next numbers are taken', () => {
    expect(uniqueNames(['talk (2).md', 'talk (3).md', 'talk.md', 'talk.md'])).toEqual([
      'talk (2).md',
      'talk (3).md',
      'talk.md',
      'talk (4).md',
    ]);
  });

  it('makes archive names unique case-insensitively', () => {
    expect(uniqueNames(['a.md', 'A.md', 'a.md', 'b.md'])).toEqual([
      'a.md',
      'A (2).md',
      'a (3).md',
      'b.md',
    ]);
  });
});

describe('escaping', () => {
  it('escapes inline Markdown but keeps ordinary punctuation readable', () => {
    expect(escapeMarkdownInline("It's 5.00, right? Yes!")).toBe("It's 5.00, right? Yes!");
    expect(escapeMarkdownInline('a_b*c')).toBe('a\\_b\\*c');
    expect(escapeMarkdownBlock('# heading')).toBe('\\# heading');
    expect(escapeMarkdownBlock('1. item')).toBe('1\\. item');
    expect(escapeMarkdownBlock('> quote')).toBe('\\> quote');
  });

  it('keeps subtitle cues valid', () => {
    expect(sanitizeSrtText('one\n\n\ntwo --> three')).toBe('one\ntwo -> three');
    expect(escapeVttText('<v Bob>')).toBe('&lt;v Bob&gt;');
  });
});

describe('grouping', () => {
  it('files segments under the interval their own timestamp falls in', () => {
    const segment = (id: string, start: number) => ({ id, start, end: start + 5, text: id });
    const blocks = timeBlocks(
      [
        segment('a', 0),
        segment('b', 15.2),
        segment('c', 30),
        segment('d', 38),
        segment('e', 44.9996),
      ],
      15,
    );
    expect(blocks.map((block) => block.segments.map((entry) => entry.id))).toEqual([
      ['a'],
      ['b'],
      ['c', 'd'],
      ['e'],
    ]);
  });

  it('builds paragraphs and time blocks without changing text', () => {
    const document = doc();
    expect(paragraphs(document.segments).map((group) => group.length)).toEqual([3, 1]);
    expect(timeBlocks(document.segments, 30).map((block) => block.segments.length)).toEqual([3, 1]);
  });
});

describe('translation, status, and empty transcripts', () => {
  it('labels translated transcripts as English and keeps spaces between segments', () => {
    const document = doc({
      language: 'ja',
      task: 'translate',
      segments: [
        { id: '1', start: 0, end: 1, text: 'Good morning.', language: 'ja' },
        { id: '2', start: 1, end: 2, text: 'Nice weather.', language: 'ja' },
      ],
    });
    const markdown = toMarkdown(document, preset('clean'));
    expect(markdown).toContain('- Language: English (translated from Japanese)');
    expect(markdown).toContain('Good morning. Nice weather.');
  });

  it('reports gaps without a misleading progress figure when the end was reached', () => {
    const markdown = toMarkdown(
      doc({ complete: true, gaps: [{ start: 22, end: 40, kind: 'damaged', reason: 'x' }] }),
      preset('timestamped'),
    );
    expect(markdown).toContain('- Status: Partial; 1 part could not be transcribed');
    expect(markdown).not.toContain('transcribed up to');
  });

  it('removes invisible control characters from the source name', () => {
    const markdown = toMarkdown(doc({ sourceName: 'report\u202Egpj.mp4' }), preset('clean'));
    expect(markdown).toContain('- Source: reportgpj.mp4');
    expect(markdown).not.toContain('\u202E');
  });

  it('explains an empty transcript instead of writing an empty file', () => {
    expect(toMarkdown(doc({ segments: [] }), preset('clean'))).toContain(
      '*No speech was detected.*',
    );
    expect(toPlainText(doc({ segments: [], complete: false }), false)).toContain(
      'Nothing has been transcribed yet.',
    );
  });
});

describe('Markdown preview', () => {
  it('reads headings, the details list, paragraphs, and gap notes', () => {
    const markdown = toMarkdown(
      doc({
        complete: false,
        processedSec: 44,
        gaps: [{ start: 22, end: 40, kind: 'failed', reason: '' }],
      }),
      preset('timestamped'),
    );
    const blocks = parseMarkdownPreview(markdown);
    expect(blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'my-video' });
    expect(blocks[1]).toMatchObject({ kind: 'list' });
    expect(blocks[2]).toEqual({ kind: 'heading', level: 2, text: 'Transcript' });
    expect(blocks).toContainEqual({
      kind: 'paragraph',
      lines: ['[Not transcribed: 00:00:22–00:00:40]'],
      emphasis: true,
    });
    expect(blocks).toContainEqual({
      kind: 'paragraph',
      lines: ['[00:00:00]', "Welcome to today's video. We're going to discuss three things."],
      emphasis: false,
    });
  });

  it('shows escaped text exactly as spoken, as plain text', () => {
    const spoken = '# not a heading *or* <b>bold</b> [link](x) 1. item \\ back';
    const markdown = toMarkdown(
      doc({ segments: [{ id: 'x', start: 0, end: 1, text: spoken }] }),
      preset('minimal'),
    );
    const blocks = parseMarkdownPreview(markdown);
    expect(blocks).toEqual([{ kind: 'paragraph', lines: [spoken], emphasis: false }]);
  });

  it('unescapes only real escapes', () => {
    expect(unescapeMarkdown('a\\*b\\_c \\n')).toBe('a*b_c \\n');
  });

  it('cuts long previews at a paragraph boundary', () => {
    const text = Array.from({ length: 50 }, (_, index) => `Paragraph ${index}.`).join('\n\n');
    const excerpt = previewExcerpt(text, 200);
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(200);
    expect(excerpt.text.endsWith('.')).toBe(true);
    expect(previewExcerpt('short', 200)).toEqual({ text: 'short', truncated: false });
  });
});
