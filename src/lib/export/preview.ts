/**
 * A small reader for the Markdown this app writes (headings, a metadata list, paragraphs, and
 * italic gap notes), used for the in-page preview. The result is plain data rendered with React
 * text nodes, so transcript text can never become HTML or script, whatever it contains.
 */
export type PreviewBlock =
  | { kind: 'heading'; level: 1 | 2; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'paragraph'; lines: string[]; emphasis: boolean };

/** CommonMark lets any ASCII punctuation character be escaped with a backslash. */
const ESCAPED = /\\([!-/:-@[-`{-~])/g;

export function unescapeMarkdown(text: string): string {
  return text.replace(ESCAPED, '$1');
}

/** An autolink, <https://...>: its contents are shown as they are, without escapes. */
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/g;

/** Inline text of the metadata list, where a source link may be written as an autolink. */
function inlineText(text: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(AUTOLINK)) {
    out += unescapeMarkdown(text.slice(last, match.index)) + match[1];
    last = match.index + match[0].length;
  }
  return out + unescapeMarkdown(text.slice(last));
}

export function parseMarkdownPreview(markdown: string): PreviewBlock[] {
  const blocks: PreviewBlock[] = [];
  for (const chunk of markdown.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = chunk.split('\n').filter((line) => line.trim() !== '');
    const first = lines[0];
    if (first === undefined) continue;

    const heading = /^(#{1,2}) +(.*)$/.exec(first);
    if (heading && lines.length === 1) {
      blocks.push({
        kind: 'heading',
        level: heading[1] === '#' ? 1 : 2,
        text: unescapeMarkdown(heading[2] ?? ''),
      });
      continue;
    }
    if (lines.every((line) => line.startsWith('- '))) {
      blocks.push({ kind: 'list', items: lines.map((line) => inlineText(line.slice(2))) });
      continue;
    }
    // A whole paragraph wrapped in single asterisks (the "not transcribed" notes).
    const emphasis = lines.length === 1 && /^\*[^*].*[^\\]\*$/.test(first);
    blocks.push({
      kind: 'paragraph',
      lines: (emphasis ? [first.slice(1, -1)] : lines).map(unescapeMarkdown),
      emphasis,
    });
  }
  return blocks;
}

/**
 * Shortens long text for on-screen preview, cutting at a paragraph (or line) boundary. Downloads
 * and copies always use the full text.
 */
export function previewExcerpt(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const slice = text.slice(0, limit);
  const paragraphEnd = slice.lastIndexOf('\n\n');
  const lineEnd = slice.lastIndexOf('\n');
  const cut = paragraphEnd > limit / 2 ? paragraphEnd : lineEnd > 0 ? lineEnd : limit;
  return { text: text.slice(0, cut), truncated: true };
}
