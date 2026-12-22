import { describe, expect, it } from 'vitest';
import {
  checkMediaUrl,
  checkRedirectTarget,
  isPrivateHost,
  looksSigned,
  redactUrl,
  type UrlCheck,
  type UrlRules,
} from './url';

const PUBLIC: UrlRules = { allowPrivateNetwork: false, pageProtocol: 'https:' };
const LOCAL_ALLOWED: UrlRules = { allowPrivateNetwork: true, pageProtocol: 'https:' };

function ok(check: UrlCheck) {
  if (!check.ok) throw new Error(`expected a valid link, got ${check.error.code}`);
  return check.descriptor;
}

function code(check: UrlCheck) {
  return check.ok ? 'ok' : check.error.code;
}

describe('checkMediaUrl: normalization', () => {
  it('accepts a direct https link as it is', () => {
    const descriptor = ok(checkMediaUrl('https://example.com/video.mp4', PUBLIC));
    expect(descriptor.url).toBe('https://example.com/video.mp4');
    expect(descriptor.displayUrl).toBe('https://example.com/video.mp4');
    expect(descriptor.host).toBe('example.com');
    expect(descriptor.redacted).toBe(false);
    expect(descriptor.provider).toBe('direct');
    expect(descriptor.classification).toEqual({
      kind: 'direct',
      extension: 'mp4',
      mediaHint: 'video',
    });
  });

  it('assumes https when the scheme is missing', () => {
    expect(ok(checkMediaUrl('example.com/a.mp3', PUBLIC)).url).toBe('https://example.com/a.mp3');
    expect(ok(checkMediaUrl('//cdn.example.com/a.mp3', PUBLIC)).url).toBe(
      'https://cdn.example.com/a.mp3',
    );
  });

  it('lowercases the host, drops the default port and the fragment', () => {
    const descriptor = ok(checkMediaUrl('HTTPS://Media.Example.COM:443/Talk.MP4#t=30', PUBLIC));
    expect(descriptor.url).toBe('https://media.example.com/Talk.MP4');
  });

  it('keeps query parameters exactly as given, in their order', () => {
    const link =
      'https://bucket.s3.amazonaws.com/rec.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20261213&X-Amz-Expires=3600&X-Amz-Signature=abc123&b=2&a=1';
    expect(ok(checkMediaUrl(link, PUBLIC)).url).toBe(link);
  });

  it.each([
    ['https://archive.org/details/town-hall', 'internet-archive', 'Internet Archive'],
    [
      'https://commons.wikimedia.org/wiki/File:Speech.ogg',
      'wikimedia-commons',
      'Wikimedia Commons',
    ],
  ])('leaves pages that the companion knows to it: %s', (page, source, sourceName) => {
    const descriptor = ok(checkMediaUrl(page, PUBLIC));
    expect(descriptor.provider).toBe('companion');
    expect(descriptor.classification).toEqual({ kind: 'companion-page', source, sourceName });
    // Old links to these websites are often http, which they redirect to https.
    expect(ok(checkMediaUrl(page.replace('https:', 'http:'), PUBLIC)).url).toBe(page);
  });

  it('downloads files of those websites directly', () => {
    const file = 'https://archive.org/download/town-hall/evening.mp3';
    expect(ok(checkMediaUrl(file, PUBLIC)).provider).toBe('direct');
    expect(code(checkMediaUrl(file.replace('https:', 'http:'), PUBLIC))).toBe('insecure-url');
  });

  it('keeps encoded file names and international domains working', () => {
    const descriptor = ok(checkMediaUrl('https://exämple.com/My%20Talk%20(final).m4a', PUBLIC));
    expect(descriptor.url).toBe('https://xn--exmple-cua.com/My%20Talk%20(final).m4a');
    expect(descriptor.classification).toMatchObject({ extension: 'm4a', mediaHint: 'audio' });
  });

  it('unwraps links pasted in angle brackets or quotes', () => {
    expect(ok(checkMediaUrl('  <https://example.com/a.wav>  ', PUBLIC)).url).toBe(
      'https://example.com/a.wav',
    );
    expect(ok(checkMediaUrl('"https://example.com/a.wav"', PUBLIC)).url).toBe(
      'https://example.com/a.wav',
    );
  });

  it('rejects empty text, spaces inside, and malformed addresses', () => {
    expect(code(checkMediaUrl('', PUBLIC))).toBe('invalid-url');
    expect(code(checkMediaUrl('   ', PUBLIC))).toBe('invalid-url');
    expect(code(checkMediaUrl('not a url', PUBLIC))).toBe('invalid-url');
    expect(code(checkMediaUrl('https://', PUBLIC))).toBe('invalid-url');
    expect(code(checkMediaUrl('https://exa mple.com/a.mp4', PUBLIC))).toBe('invalid-url');
  });
});

describe('checkMediaUrl: schemes and credentials', () => {
  it.each([
    ['javascript:alert(1)', 'javascript:'],
    ['JavaScript:alert(document.cookie)', 'javascript:'],
    ['file:///C:/Users/me/video.mp4', 'file:'],
    ['data:video/mp4;base64,AAAA', 'data:'],
    ['blob:https://example.com/0f9a', 'blob:'],
    ['ftp://example.com/a.mp4', 'ftp:'],
    ['mailto:someone@example.com', 'mailto:'],
  ])('rejects %s', (link, scheme) => {
    const check = checkMediaUrl(link, LOCAL_ALLOWED);
    expect(code(check)).toBe('unsupported-scheme');
    if (!check.ok) {
      expect(check.error.message).not.toContain(link);
      expect(check.error.message.length + (check.error.hint?.length ?? 0)).toBeGreaterThan(20);
      if (scheme === 'file:') expect(check.error.message).toContain('Upload files');
    }
  });

  it('does not mistake host:port for a scheme', () => {
    expect(code(checkMediaUrl('localhost:8080/a.mp4', PUBLIC))).toBe('private-network');
    expect(ok(checkMediaUrl('localhost:8080/a.mp4', LOCAL_ALLOWED)).url).toBe(
      'https://localhost:8080/a.mp4',
    );
    expect(ok(checkMediaUrl('example.com:8443/a.mp4', PUBLIC)).url).toBe(
      'https://example.com:8443/a.mp4',
    );
  });

  it('rejects links with a user name or password', () => {
    expect(code(checkMediaUrl('https://user:pass@example.com/a.mp4', PUBLIC))).toBe(
      'credentials-in-url',
    );
    expect(code(checkMediaUrl('https://token@example.com/a.mp4', PUBLIC))).toBe(
      'credentials-in-url',
    );
  });
});

describe('checkMediaUrl: private networks and insecure links', () => {
  it.each([
    'http://localhost/a.mp4',
    'http://LOCALHOST./a.mp4',
    'http://media.localhost/a.mp4',
    'http://127.0.0.1:8000/a.mp4',
    'http://127.12.0.1/a.mp4',
    'http://2130706433/a.mp4',
    'http://0x7f.0.0.1/a.mp4',
    'http://0.0.0.0/a.mp4',
    'http://10.0.0.5/a.mp4',
    'http://172.16.4.1/a.mp4',
    'http://172.31.255.255/a.mp4',
    'http://192.168.1.10/a.mp4',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/a.mp4',
    'http://[::1]/a.mp4',
    'http://[fd12:3456::1]/a.mp4',
    'http://[fe80::1]/a.mp4',
    'http://[::ffff:127.0.0.1]/a.mp4',
    'http://nas.local/a.mp4',
    'http://printer.home.arpa/a.mp4',
    'http://intranet/a.mp4',
    'https://service.internal/a.mp4',
  ])('blocks %s by default', (link) => {
    expect(code(checkMediaUrl(link, { allowPrivateNetwork: false, pageProtocol: 'http:' }))).toBe(
      'private-network',
    );
  });

  it('allows private addresses when the user allowed them', () => {
    const rules: UrlRules = { allowPrivateNetwork: true, pageProtocol: 'http:' };
    expect(ok(checkMediaUrl('http://192.168.1.10/a.mp4', rules)).url).toBe(
      'http://192.168.1.10/a.mp4',
    );
    expect(ok(checkMediaUrl('http://localhost:4321/a.mp4', rules)).host).toBe('localhost');
  });

  it('treats public addresses as public', () => {
    for (const host of ['8.8.8.8', '172.32.0.1', '192.169.0.1', 'example.com', 'a.b.example']) {
      expect(isPrivateHost(host)).toBe(false);
    }
  });

  it('blocks insecure links on a secure page, except loopback', () => {
    expect(code(checkMediaUrl('http://example.com/a.mp4', PUBLIC))).toBe('insecure-url');
    expect(ok(checkMediaUrl('http://localhost:4321/a.mp4', LOCAL_ALLOWED)).url).toBe(
      'http://localhost:4321/a.mp4',
    );
    expect(code(checkMediaUrl('http://192.168.1.2/a.mp4', LOCAL_ALLOWED))).toBe('insecure-url');
    expect(
      ok(
        checkMediaUrl('http://example.com/a.mp4', {
          allowPrivateNetwork: false,
          pageProtocol: 'http:',
        }),
      ).url,
    ).toBe('http://example.com/a.mp4');
  });
});

describe('redactUrl', () => {
  it('removes signatures and tokens but keeps ordinary parameters', () => {
    const { displayUrl, redacted } = redactUrl(
      'https://bucket.s3.amazonaws.com/rec.mp4?X-Amz-Algorithm=AWS4&X-Amz-Credential=AKIA&X-Amz-Signature=abc&response-content-type=video%2Fmp4&part=2',
    );
    expect(redacted).toBe(true);
    expect(displayUrl).toBe(
      'https://bucket.s3.amazonaws.com/rec.mp4?response-content-type=video%2Fmp4&part=2',
    );
  });

  it.each([
    'https://cdn.example.com/a.mp4?token=s3cr3t',
    'https://cdn.example.com/a.mp4?access_token=s3cr3t',
    'https://cdn.example.com/a.mp4?api_key=s3cr3t',
    'https://cdn.example.com/a.mp4?sig=s3cr3t&se=2026-12-31',
    'https://d111.cloudfront.net/a.mp4?Policy=s3cr3t&Signature=s3cr3t&Key-Pair-Id=K1',
    'https://storage.googleapis.com/b/a.mp4?X-Goog-Signature=s3cr3t',
    'https://cdn.example.com/a.mp4?hdnts=exp%3D1~hmac%3Ds3cr3t',
    'https://cdn.example.com/a.mp4?t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.s3cr3t',
    // Discord attachment links: expiry, issue time, and signature.
    'https://cdn.discordapp.com/attachments/1/2/a.mp4?ex=s3cr3t&is=s3cr3t&hm=s3cr3t&',
  ])('hides secrets in %s', (link) => {
    const { displayUrl, redacted } = redactUrl(link);
    expect(redacted).toBe(true);
    expect(displayUrl).not.toContain('s3cr3t');
    expect(displayUrl.startsWith('https://')).toBe(true);
  });

  it('leaves links without secrets unchanged and drops the fragment', () => {
    expect(redactUrl('https://example.com/a.mp4?download=1')).toEqual({
      displayUrl: 'https://example.com/a.mp4?download=1',
      redacted: false,
    });
    expect(redactUrl('https://example.com/a.mp4#t=10').displayUrl).toBe(
      'https://example.com/a.mp4',
    );
  });

  it('removes credentials', () => {
    const { displayUrl, redacted } = redactUrl('https://me:hunter2@example.com/a.mp4');
    expect(redacted).toBe(true);
    expect(displayUrl).toBe('https://example.com/a.mp4');
  });

  it('flags links that are likely to expire', () => {
    expect(looksSigned('https://x.example/a.mp4?X-Amz-Expires=60&X-Amz-Signature=1')).toBe(true);
    expect(looksSigned('https://x.example/a.mp4?expires=1700000000')).toBe(true);
    expect(looksSigned('https://x.example/a.mp4?download=1')).toBe(false);
  });
});

describe('checkRedirectTarget', () => {
  const rules = { allowPrivateNetwork: false };

  it('accepts staying put or moving to another public https address', () => {
    expect(checkRedirectTarget('https://a.example/x.mp4', 'https://a.example/x.mp4', rules)).toBe(
      true,
    );
    expect(checkRedirectTarget('https://a.example/x', 'https://cdn.example/x.mp4', rules)).toBe(
      true,
    );
  });

  it('refuses a downgrade to http or a jump into the local network', () => {
    expect(checkRedirectTarget('https://a.example/x', 'http://a.example/x.mp4', rules)).toBe(false);
    expect(checkRedirectTarget('https://a.example/x', 'https://192.168.0.1/x.mp4', rules)).toBe(
      false,
    );
    expect(
      checkRedirectTarget('https://a.example/x', 'https://192.168.0.1/x.mp4', {
        allowPrivateNetwork: true,
      }),
    ).toBe(true);
  });
});
