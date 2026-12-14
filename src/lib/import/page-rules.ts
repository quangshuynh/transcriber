import type { UrlRules } from './url';

/** The rules a link typed into this page is checked against. */
export function pageRules(allowPrivateNetwork: boolean): UrlRules {
  return {
    allowPrivateNetwork,
    pageProtocol: typeof location === 'undefined' ? null : location.protocol,
  };
}
