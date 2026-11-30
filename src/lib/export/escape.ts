import { stripUnsafeCharacters } from '../text/sanitize';

/**
 * Escapes text so Markdown renderers show it literally. Characters that start emphasis, code,
 * links, HTML, tables, or strikethrough are backslash-escaped, and so are HTML entity look-alikes.
 * Ordinary punctuation (periods, commas, quotes) is left alone so the file stays readable.
 */
export function escapeMarkdownInline(text: string): string {
  return stripUnsafeCharacters(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|~]/g, '\\$&')
    .replace(/&(?=#?[a-z0-9]+;)/gi, '\\&');
}

/** Escapes text that begins a line, where #, >, -, +, = and "1." would start a block. */
export function escapeMarkdownBlock(text: string): string {
  const inline = escapeMarkdownInline(text).replace(/^\s+/, '');
  if (/^[#>+=-]/.test(inline)) return `\\${inline}`;
  return inline.replace(/^(\d+)([.)])/, '$1\\$2');
}

/** WebVTT cue text: &, < and > must be escaped, and "-->" may not appear. */
export function escapeVttText(text: string): string {
  return stripUnsafeCharacters(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/--&gt;/g, '--&#62;');
}

/** SubRip cue text: no blank lines (they end a cue) and no "-->" (it looks like a timing line). */
export function sanitizeSrtText(text: string): string {
  return stripUnsafeCharacters(text)
    .replace(/-->/g, '->')
    .replace(/\r?\n\s*\r?\n/g, '\n')
    .trim();
}
