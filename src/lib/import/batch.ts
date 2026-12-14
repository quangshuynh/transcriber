import { checkMediaUrl, type UrlCheck, type UrlRules } from './url';

/** One line of a pasted list of links. */
export interface BatchEntry {
  /** 1-based line number in the pasted text. */
  line: number;
  /** The line as entered, trimmed (untrusted; never shown without sanitizing). */
  input: string;
  check: UrlCheck;
  /** Line number of an earlier entry with the same link, or null. */
  duplicateOf: number | null;
}

export interface BatchSummary {
  /** Lines with a link on them (blank lines and comments are not counted). */
  total: number;
  /** Links that can be imported (duplicates excluded). */
  valid: number;
  invalid: number;
  duplicates: number;
}

/**
 * Splits pasted text into links, one per line, keeping their order. Blank lines and lines
 * starting with "#" are skipped. Every line is checked on its own, so one bad line never rejects
 * the rest, and a link repeated in the list is marked as a duplicate of its first appearance.
 */
export function parseUrlList(text: string, rules: UrlRules): BatchEntry[] {
  const entries: BatchEntry[] = [];
  const firstLine = new Map<string, number>();
  text.split(/\r\n|\r|\n/).forEach((raw, index) => {
    const input = raw.trim();
    if (!input || input.startsWith('#')) return;
    const line = index + 1;
    const check = checkMediaUrl(input, rules);
    let duplicateOf: number | null = null;
    if (check.ok) {
      const earlier = firstLine.get(check.descriptor.url);
      if (earlier === undefined) firstLine.set(check.descriptor.url, line);
      else duplicateOf = earlier;
    }
    entries.push({ line, input, check, duplicateOf });
  });
  return entries;
}

export function summarizeBatch(entries: readonly BatchEntry[]): BatchSummary {
  let valid = 0;
  let invalid = 0;
  let duplicates = 0;
  for (const entry of entries) {
    if (!entry.check.ok) invalid += 1;
    else if (entry.duplicateOf !== null) duplicates += 1;
    else valid += 1;
  }
  return { total: entries.length, valid, invalid, duplicates };
}
