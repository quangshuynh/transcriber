export type MediaKind = 'video' | 'audio' | 'unknown';

/** Extensions users commonly pick. Actual support is decided by inspecting the file contents. */
export const VIDEO_EXTENSIONS = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'ts', 'mts', 'm2ts'];
export const AUDIO_EXTENSIONS = ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'weba'];

/**
 * Value for the file input's `accept` attribute. The generic MIME wildcards keep the system
 * picker useful on mobile, while the extensions cover desktop pickers that ignore MIME types.
 */
export const ACCEPT_ATTRIBUTE = [
  'video/*',
  'audio/*',
  ...VIDEO_EXTENSIONS.map((ext) => `.${ext}`),
  ...AUDIO_EXTENSIONS.map((ext) => `.${ext}`),
].join(',');

export function getExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** Best-effort guess used only for icons before the file has been inspected. */
export function guessMediaKind(file: { name: string; type: string }): MediaKind {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  const ext = getExtension(file.name);
  if (VIDEO_EXTENSIONS.includes(ext)) return 'video';
  if (AUDIO_EXTENSIONS.includes(ext)) return 'audio';
  return 'unknown';
}
