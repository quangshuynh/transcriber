import type { ImportProviderId, UrlClassification } from './types';

/**
 * A way of retrieving the media behind a link. The direct provider downloads the file a link
 * points at; the companion, an optional app on the user's computer, retrieves the recording of a
 * page. Providers for other sources (a browser extension, caption files) would be added to the
 * list below, each saying which links it handles; the queue only ever receives the retrieved
 * file, whichever provider fetched it.
 */
export interface ImportProvider {
  id: ImportProviderId;
  name: string;
  handles: (classification: UrlClassification) => boolean;
}

export const DIRECT_MEDIA_PROVIDER: ImportProvider = {
  id: 'direct',
  name: 'Direct media link',
  handles: (classification) => classification.kind === 'direct',
};

/** Also retrieves direct links, when the user asks for that after the browser could not. */
export const COMPANION_PROVIDER: ImportProvider = {
  id: 'companion',
  name: 'Local companion',
  handles: (classification) => classification.kind === 'companion-page',
};

const PROVIDERS: readonly ImportProvider[] = [DIRECT_MEDIA_PROVIDER, COMPANION_PROVIDER];

/** The provider that can import a link, or null when none can (for example a video page). */
export function providerFor(classification: UrlClassification): ImportProvider | null {
  return PROVIDERS.find((provider) => provider.handles(classification)) ?? null;
}
