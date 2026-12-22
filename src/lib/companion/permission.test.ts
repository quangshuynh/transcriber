import { afterEach, describe, expect, it, vi } from 'vitest';
import { companionSupport, loopbackPermission } from './permission';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loopbackPermission', () => {
  it.each(['granted', 'prompt', 'denied'])('passes on that it is %s', async (state) => {
    const query = vi.fn(async () => ({ state }));
    vi.stubGlobal('navigator', { permissions: { query } });
    expect(await loopbackPermission()).toBe(state);
    expect(query).toHaveBeenCalledExactlyOnceWith({ name: 'loopback-network' });
  });

  it('does not guess where the browser does not know the permission', async () => {
    const query = vi.fn(async () => {
      throw new TypeError("'loopback-network' is not a valid value for enumeration PermissionName");
    });
    vi.stubGlobal('navigator', { permissions: { query } });
    expect(await loopbackPermission()).toBe('unknown');
    vi.stubGlobal('navigator', {});
    expect(await loopbackPermission()).toBe('unknown');
  });
});

describe('loopbackPermission on a page from this computer', () => {
  it('needs none', async () => {
    const query = vi.fn(async () => ({ state: 'denied' }));
    vi.stubGlobal('navigator', { permissions: { query } });
    vi.stubGlobal('location', { hostname: 'localhost' });
    expect(await loopbackPermission()).toBe('granted');
    vi.stubGlobal('location', { hostname: 'quangshuynh.github.io' });
    expect(await loopbackPermission()).toBe('denied');
  });
});

describe('companionSupport', () => {
  const GOOGLE = 'Google Inc.';
  const APPLE = 'Apple Computer, Inc.';
  it.each([
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/159.0.0.0 Safari/537.36',
      GOOGLE,
      'supported',
    ],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:159.0) Gecko/20100101 Firefox/159.0', '', 'supported'],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/27.2 Safari/605.1.15',
      APPLE,
      'safari',
    ],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/159.0.0.0', GOOGLE, 'supported'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) CriOS/159.0', APPLE, 'mobile'],
    ['Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/159.0.0.0 Mobile', GOOGLE, 'mobile'],
  ])('%s', (userAgent, vendor, expected) => {
    expect(companionSupport({ userAgent, vendor })).toBe(expected);
  });
});
