/** A web page whose recording the companion can retrieve. */
export interface CompanionPage {
  /** The source's id in the companion's protocol. */
  source: string;
  /** The website's name, e.g. "Internet Archive". */
  sourceName: string;
}

interface PageRule extends CompanionPage {
  hosts: readonly string[];
  path: RegExp;
}

/**
 * The pages the companion supports, recognized the way it does (companion/…/sources.py). It has
 * the last word: these rules only decide which links are sent to it instead of being downloaded.
 */
const PAGES: readonly PageRule[] = [
  {
    source: 'internet-archive',
    sourceName: 'Internet Archive',
    hosts: ['archive.org', 'www.archive.org'],
    path: /^\/(?:details|embed)\/[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[^/].*)?\/?$/,
  },
  {
    source: 'wikimedia-commons',
    sourceName: 'Wikimedia Commons',
    hosts: ['commons.wikimedia.org', 'commons.m.wikimedia.org'],
    path: /^\/wiki\/File:[^/]+$/,
  },
];

/** The page a link leads to, when it is one that the companion imports from. */
export function companionPage(url: URL): CompanionPage | null {
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const rule = PAGES.find((page) => page.hosts.includes(hostname) && page.path.test(url.pathname));
  return rule ? { source: rule.source, sourceName: rule.sourceName } : null;
}

/** Names of the websites whose pages the companion imports from, for help text. */
export const COMPANION_PAGE_NAMES: readonly string[] = PAGES.map((page) => page.sourceName);
