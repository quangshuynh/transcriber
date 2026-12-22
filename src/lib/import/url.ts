import { companionPage } from '../companion/pages';
import { classifyUrl } from './classify';
import { describeImportError } from './errors';
import { providerFor } from './providers';
import type { ImportErrorCode, ImportErrorInfo, MediaSourceDescriptor } from './types';

/** What a link must satisfy to be imported. */
export interface UrlRules {
  /**
   * Allow this device and private network addresses (localhost, 192.168.x.x, *.local). Off by
   * default, so a pasted link cannot make the browser reach devices on the user's network.
   */
  allowPrivateNetwork: boolean;
  /** The page's own protocol: a page served over https cannot download http media. */
  pageProtocol: string | null;
}

export type UrlCheck =
  { ok: true; descriptor: MediaSourceDescriptor } | { ok: false; error: ImportErrorInfo };

/** A scheme at the start of the text ("https:", "javascript:"), but not "host:8080". */
const SCHEME = /^([a-z][a-z0-9+.-]*):(?!\d)/i;

/** Text users commonly paste around a link: angle brackets, quotes, or a trailing period. */
function unwrap(input: string): string {
  let text = input.trim();
  const pairs: [string, string][] = [
    ['<', '>'],
    ['"', '"'],
    ["'", "'"],
    ['(', ')'],
  ];
  for (const [open, close] of pairs) {
    if (text.length > 1 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(1, -1).trim();
    }
  }
  return text;
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((value) => value <= 255) ? numbers : null;
}

function isPrivateIpv4([a, b]: number[]): boolean {
  if (a === undefined || b === undefined) return false;
  return (
    a === 0 || // "this network"
    a === 10 ||
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // shared address space (carrier-grade NAT)
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast and reserved
  );
}

/** IPv6 as the URL parser writes it: lowercase, compressed, without brackets. */
function isPrivateIpv6(address: string): boolean {
  if (address === '::1' || address === '::') return true;
  // IPv4-mapped addresses (::ffff:7f00:1 is 127.0.0.1).
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address);
  if (mapped) {
    const high = Number.parseInt(mapped[1] ?? '0', 16);
    const low = Number.parseInt(mapped[2] ?? '0', 16);
    return isPrivateIpv4([high >> 8, high & 255, low >> 8, low & 255]);
  }
  const first = Number.parseInt(address.split(':')[0] || '0', 16);
  return (
    (first & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (first & 0xff00) === 0xff00 // multicast
  );
}

/** Name suffixes that only resolve inside a local network. */
const LOCAL_SUFFIXES = ['.local', '.internal', '.intranet', '.lan', '.home.arpa', '.corp'];

/**
 * Whether a host is this device or on a private network: loopback and private IP ranges,
 * localhost names, single-label names (resolved through local search domains), and suffixes
 * reserved for local networks. Works on the host as the URL parser normalizes it, so forms like
 * http://2130706433/ (127.0.0.1) are caught too.
 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) return isPrivateIpv6(host.slice(1, -1));
  const ipv4 = parseIpv4(host);
  if (ipv4) return isPrivateIpv4(ipv4);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (!host.includes('.')) return true;
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Loopback hosts, which browsers treat as secure even over http. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    parseIpv4(host)?.[0] === 127
  );
}

/** Query parameter names that carry access tokens, signatures, or credentials. */
const SENSITIVE_NAMES = new Set([
  'auth',
  'code',
  'e',
  'ex',
  'exp',
  'expires',
  'expiry',
  'hash',
  'hdnea',
  'hdnts',
  'hm',
  'is',
  'key',
  'key-pair-id',
  'oe',
  'oh',
  'policy',
  'rlkey',
  'sas',
  'se',
  'sid',
  'sig',
  'signed',
  'skoid',
  'sktid',
  'skt',
  'ske',
  'sks',
  'skv',
  'sp',
  'sr',
  'st',
  'sv',
  'spr',
  'srt',
  'ss',
  '__token__',
]);
const SENSITIVE_PREFIXES = ['x-amz-', 'x-goog-', 'x-oss-', '_nc_'];
const SENSITIVE_FRAGMENTS = [
  'token',
  'signature',
  'secret',
  'password',
  'passwd',
  'credential',
  'apikey',
  'api_key',
  'api-key',
  'auth',
  'session',
  'expire',
  'jwt',
  'hmac',
];
/** Names that suggest a link stops working after a while. */
const EXPIRY_NAMES = new Set(['e', 'exp', 'expires', 'expiry', 'oe', 'se', 'policy']);

function isSensitiveParameter(name: string, value: string): boolean {
  const key = name.toLowerCase();
  return (
    SENSITIVE_NAMES.has(key) ||
    SENSITIVE_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    SENSITIVE_FRAGMENTS.some((fragment) => key.includes(fragment)) ||
    // A JSON Web Token, whatever the parameter is called.
    /^eyJ[\w-]{8,}\.[\w-]+\./.test(value)
  );
}

/**
 * The link without credentials, the fragment, or query parameters that look like access tokens
 * or signatures, so it can be shown, stored, exported, or put in a message without exposing
 * them. Ordinary parameters are kept in their original order. Errs on the side of removing.
 */
export function redactUrl(input: string | URL): { displayUrl: string; redacted: boolean } {
  let url: URL;
  try {
    url = new URL(String(input));
  } catch {
    return { displayUrl: '', redacted: true };
  }
  let redacted = url.username !== '' || url.password !== '';
  url.username = '';
  url.password = '';
  url.hash = '';
  const kept = new URLSearchParams();
  for (const [name, value] of new URLSearchParams(url.search)) {
    if (isSensitiveParameter(name, value)) redacted = true;
    else kept.append(name, value);
  }
  if (redacted) url.search = kept.toString();
  return { displayUrl: url.href, redacted };
}

/** True when a link carries an expiry or signature, so a refusal likely means it expired. */
export function looksSigned(input: string): boolean {
  try {
    const url = new URL(input);
    for (const [name] of new URLSearchParams(url.search)) {
      const key = name.toLowerCase();
      if (
        EXPIRY_NAMES.has(key) ||
        key.includes('signature') ||
        key.includes('expire') ||
        key === 'sig' ||
        key.includes('token')
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function fail(
  code: ImportErrorCode,
  context?: Parameters<typeof describeImportError>[1],
): UrlCheck {
  return { ok: false, error: describeImportError(code, context) };
}

/**
 * Checks a link the user entered and normalizes it. Accepts links without a scheme (https is
 * assumed) and pasted forms such as <https://...>. Rejects anything but http and https, links
 * with credentials, private network addresses unless allowed, insecure links on a secure page,
 * and pages of video sites, each with its own explanation. Query parameters are kept exactly as
 * given, because signed links depend on them; only the fragment, which is never sent, is dropped.
 */
export function checkMediaUrl(input: string, rules: UrlRules): UrlCheck {
  const text = unwrap(input);
  if (!text || /\s/.test(text)) return fail('invalid-url');
  const scheme = SCHEME.exec(text)?.[1]?.toLowerCase();
  if (scheme && scheme !== 'http' && scheme !== 'https') {
    return fail('unsupported-scheme', { scheme: `${scheme}:` });
  }
  const candidate = scheme ? text : text.startsWith('//') ? `https:${text}` : `https://${text}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return fail('invalid-url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return fail('unsupported-scheme', { scheme: url.protocol });
  }
  if (url.username || url.password) return fail('credentials-in-url');
  if (!url.hostname) return fail('invalid-url');
  // Old links to the pages the companion knows are often http, which those websites redirect.
  if (url.protocol === 'http:' && companionPage(url)) url.protocol = 'https:';
  if (!rules.allowPrivateNetwork && isPrivateHost(url.hostname)) return fail('private-network');
  if (
    rules.pageProtocol === 'https:' &&
    url.protocol === 'http:' &&
    !isLoopbackHost(url.hostname)
  ) {
    return fail('insecure-url');
  }
  url.hash = '';

  const classification = classifyUrl(url);
  if (classification.kind === 'platform-page') {
    return fail('platform-page', {
      platformName: classification.platformName,
      pageLabel: classification.pageLabel,
    });
  }
  const provider = providerFor(classification);
  if (!provider) return fail('unknown');
  const { displayUrl, redacted } = redactUrl(url);
  return {
    ok: true,
    descriptor: {
      url: url.href,
      displayUrl,
      host: url.hostname,
      redacted,
      classification,
      provider: provider.id,
    },
  };
}

/**
 * Checks where a request ended up after redirects. A link may not lead to a private network
 * address (unless those are allowed) or from https down to http.
 */
export function checkRedirectTarget(
  original: string,
  final: string,
  rules: Pick<UrlRules, 'allowPrivateNetwork'>,
): boolean {
  if (!final || final === original) return true;
  try {
    const from = new URL(original);
    const to = new URL(final);
    if (to.protocol !== 'http:' && to.protocol !== 'https:') return false;
    if (from.protocol === 'https:' && to.protocol === 'http:') return false;
    if (!rules.allowPrivateNetwork && isPrivateHost(to.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}
