import { sanitizeDisplayName } from '../text/sanitize';

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const INVALID_CHARACTERS = /[<>:"/\\|?*]/g;
const MAX_BASE_LENGTH = 150;

/** The file name without its extension ("my-video.mp4" -> "my-video"). */
export function baseName(name: string): string {
  const file = name.split(/[\\/]/).pop() ?? name;
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(0, dot) : file;
}

/**
 * Makes a file name that is valid on Windows, macOS, and Linux while keeping the original name
 * recognizable, including non-Latin characters: path separators, reserved characters, control
 * characters, and reserved device names are removed or replaced.
 */
export function safeFileStem(name: string, fallback = 'transcript'): string {
  let stem = sanitizeDisplayName(baseName(name), '')
    .replace(INVALID_CHARACTERS, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (Array.from(stem).length > MAX_BASE_LENGTH) {
    stem = Array.from(stem).slice(0, MAX_BASE_LENGTH).join('').trim();
  }
  if (!stem) return fallback;
  if (RESERVED_WINDOWS_NAMES.test(stem)) stem = `${stem}_`;
  return stem;
}

/** "my-video.mp4" + "md" -> "my-video.md"; partial transcripts are labelled as such. */
export function outputFileName(sourceName: string, extension: string, partial = false): string {
  return `${safeFileStem(sourceName)}${partial ? ' (partial)' : ''}.${extension}`;
}

/** Makes names unique within an archive: "a.md", "a (2).md", "a (3).md". */
export function uniqueNames(names: readonly string[]): string[] {
  const used = new Map<string, number>();
  return names.map((name) => {
    const key = name.toLowerCase();
    const count = used.get(key) ?? 0;
    used.set(key, count + 1);
    if (count === 0) return name;
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let number = count + 1;
    let candidate = `${stem} (${number})${extension}`;
    while (used.has(candidate.toLowerCase())) {
      number += 1;
      candidate = `${stem} (${number})${extension}`;
    }
    used.set(candidate.toLowerCase(), 1);
    return candidate;
  });
}
