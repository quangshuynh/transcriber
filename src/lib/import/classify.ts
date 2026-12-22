import { companionPage } from '../companion/pages';
import { AUDIO_EXTENSIONS, VIDEO_EXTENSIONS, getExtension } from '../files/kinds';
import type { PlatformId, UrlClassification } from './types';

interface PlatformRule {
  id: PlatformId;
  name: string;
  /** Sites whose pages these are; their subdomains are included. */
  hosts: readonly string[];
  /**
   * Subdomains that serve the platform's media files: a link there that names a media file is
   * treated as a direct link (whether the host allows the download is up to the host).
   */
  mediaHosts?: readonly string[];
  /** What kind of page the link is, for the explanation. */
  label: (url: URL) => string;
}

const firstSegment = (url: URL) => url.pathname.split('/')[1]?.toLowerCase() ?? '';

/**
 * Video sites whose page addresses are recognized without any request, so a pasted page link
 * gets a specific explanation instead of a failed download. Recognizing a site does not mean it
 * can be imported: none of these pages is a media file, and nothing here extracts media from
 * them. Another import provider could handle some of them in the future.
 */
const PLATFORMS: readonly PlatformRule[] = [
  {
    id: 'youtube',
    name: 'YouTube',
    hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
    label: (url) => {
      if (url.hostname.startsWith('music.')) return 'YouTube Music page';
      const segment = firstSegment(url);
      if (segment === 'shorts') return 'YouTube Shorts page';
      if (segment === 'live') return 'YouTube live stream page';
      if (segment === 'playlist') return 'YouTube playlist';
      if (segment.startsWith('@') || ['channel', 'c', 'user'].includes(segment)) {
        return 'YouTube channel page';
      }
      if (url.hostname.endsWith('youtu.be') || ['watch', 'embed', 'v'].includes(segment)) {
        return 'YouTube video page';
      }
      return 'YouTube page';
    },
  },
  {
    id: 'x',
    name: 'X (Twitter)',
    hosts: ['x.com', 'twitter.com'],
    label: (url) => (url.pathname.includes('/status/') ? 'post on X' : 'page on X'),
  },
  {
    id: 'instagram',
    name: 'Instagram',
    hosts: ['instagram.com', 'instagr.am'],
    label: (url) => {
      const segment = firstSegment(url);
      if (segment === 'reel' || segment === 'reels') return 'Instagram reel';
      if (segment === 'p') return 'Instagram post';
      if (segment === 'stories') return 'Instagram story';
      if (segment === 'tv') return 'Instagram video';
      return 'Instagram page';
    },
  },
  {
    id: 'tiktok',
    name: 'TikTok',
    hosts: ['tiktok.com'],
    label: (url) =>
      url.pathname.includes('/video/') || /^(vm|vt)\./.test(url.hostname)
        ? 'TikTok video page'
        : firstSegment(url).startsWith('@')
          ? 'TikTok profile page'
          : 'TikTok page',
  },
  {
    id: 'facebook',
    name: 'Facebook',
    hosts: ['facebook.com', 'fb.watch', 'fb.com'],
    label: (url) => {
      if (url.hostname.endsWith('fb.watch')) return 'Facebook video page';
      if (firstSegment(url) === 'reel') return 'Facebook reel';
      if (firstSegment(url) === 'watch' || url.pathname.includes('/videos/')) {
        return 'Facebook video page';
      }
      return 'Facebook page';
    },
  },
  {
    id: 'reddit',
    name: 'Reddit',
    hosts: ['reddit.com', 'redd.it'],
    mediaHosts: ['v.redd.it', 'i.redd.it'],
    label: (url) =>
      url.pathname.includes('/comments/') || url.hostname.endsWith('redd.it')
        ? 'Reddit post'
        : 'Reddit page',
  },
  {
    id: 'vimeo',
    name: 'Vimeo',
    hosts: ['vimeo.com'],
    label: () => 'Vimeo video page',
  },
  {
    id: 'twitch',
    name: 'Twitch',
    hosts: ['twitch.tv'],
    label: (url) => {
      if (url.hostname.startsWith('clips.') || url.pathname.includes('/clip/')) {
        return 'Twitch clip page';
      }
      if (firstSegment(url) === 'videos') return 'Twitch video page';
      return 'Twitch channel page';
    },
  },
  {
    id: 'soundcloud',
    name: 'SoundCloud',
    hosts: ['soundcloud.com'],
    label: (url) => (url.pathname.includes('/sets/') ? 'SoundCloud playlist' : 'SoundCloud page'),
  },
];

function onHost(hostname: string, host: string): boolean {
  return hostname === host || hostname.endsWith(`.${host}`);
}

/** The extension of the last path segment, decoded (e.g. "Talk%201.MP4" gives "mp4"). */
export function pathExtension(url: URL): string | null {
  const segment = url.pathname.split('/').pop() ?? '';
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // A malformed escape: use the segment as written.
  }
  const extension = getExtension(decoded);
  return extension || null;
}

/**
 * Judges from the address alone what a link points at: a page the companion imports from, a page
 * of a known video site, or something that may be a media file (the server's answer decides; an
 * extension is only a hint, and pages such as /wiki/File:Speech.ogg have one too).
 */
export function classifyUrl(url: URL): UrlClassification {
  const page = companionPage(url);
  if (page) return { kind: 'companion-page', ...page };
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const extension = pathExtension(url);
  const mediaHint = extension
    ? VIDEO_EXTENSIONS.includes(extension)
      ? 'video'
      : AUDIO_EXTENSIONS.includes(extension)
        ? 'audio'
        : null
    : null;
  for (const platform of PLATFORMS) {
    if (!platform.hosts.some((host) => onHost(hostname, host))) continue;
    const mediaHost = platform.mediaHosts?.some((host) => onHost(hostname, host)) ?? false;
    if (mediaHost && mediaHint) break;
    return {
      kind: 'platform-page',
      platform: platform.id,
      platformName: platform.name,
      pageLabel: platform.label(url),
    };
  }
  return { kind: 'direct', extension, mediaHint };
}

/** Names of the recognized video sites, for help text. */
export const RECOGNIZED_PLATFORMS: readonly string[] = PLATFORMS.map((platform) => platform.name);
