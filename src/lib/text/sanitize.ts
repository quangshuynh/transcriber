/**
 * Characters that can disguise or corrupt how untrusted text (file names, transcript text) is
 * displayed: C0/C1 control characters and Unicode bidirectional overrides/isolates, which can
 * make "gpj.exe" appear as "exe.jpg".
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
/** Anything but spaces and zero-width characters (which belong inside words of some scripts). */
const VISIBLE = /[^\s\u200B-\u200F\u2060\uFEFF]/;

/**
 * Makes an untrusted file name safe to show in the interface. React already escapes HTML, so this
 * only removes invisible control characters and collapses whitespace. Returns a fallback when
 * nothing printable remains.
 */
export function sanitizeDisplayName(name: string, fallback = 'Untitled file'): string {
  const cleaned = name
    .replace(CONTROL_CHARACTERS, '')
    .replace(BIDI_CONTROLS, '')
    .replace(/[\t\n\r]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return VISIBLE.test(cleaned) ? cleaned : fallback;
}

/** Removes control and bidi-override characters while preserving line breaks and tabs. */
export function stripUnsafeCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, '').replace(BIDI_CONTROLS, '');
}
