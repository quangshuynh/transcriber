import { isLoopbackHost } from '../import/url';

/** Whether this page may contact programs on this computer. */
export type LoopbackPermission =
  | 'granted'
  /** The browser asks the user at the next request. */
  | 'prompt'
  | 'denied'
  /** The browser does not say: it does not ask at all, or knows no such permission yet. */
  | 'unknown';

/**
 * Chrome, Edge, and Firefox ask the user before a website may contact a program on the same
 * computer ("Access other apps and services on this device"). Looking the permission up never
 * makes the browser ask; only a request does.
 */
export async function loopbackPermission(): Promise<LoopbackPermission> {
  // A page that comes from this computer itself, during development, needs no permission.
  if (isLoopbackHost(globalThis.location?.hostname ?? '')) return 'granted';
  try {
    // Not in TypeScript's list of names yet. Browsers that do not know it either throw.
    const name = 'loopback-network' as PermissionName;
    return (await navigator.permissions.query({ name })).state;
  } catch {
    return 'unknown';
  }
}

/** Whether a companion can be used here at all. */
export type CompanionSupport =
  | 'supported'
  /** Safari blocks requests from secure pages to programs on the same computer. */
  | 'safari'
  /** The companion runs on Windows, macOS, and Linux. */
  | 'mobile';

export function companionSupport(
  browser: Pick<Navigator, 'userAgent' | 'vendor'> = navigator,
): CompanionSupport {
  if (/Android|iPhone|iPad|iPod/.test(browser.userAgent)) return 'mobile';
  return browser.vendor === 'Apple Computer, Inc.' ? 'safari' : 'supported';
}
