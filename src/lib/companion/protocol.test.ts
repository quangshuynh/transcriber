import { describe, expect, it } from 'vitest';
import contract from '../../../companion/tests/contract.json';
import {
  UnexpectedAnswerError,
  compatibility,
  readCapabilities,
  readHealth,
  readImport,
  readPairing,
  readRefusal,
  readSession,
} from './protocol';

describe('companion protocol', () => {
  // The companion's own tests check the same examples against the models it sends.
  it('reads every message the companion sends', () => {
    expect(readHealth(contract.health)).toEqual(contract.health);
    expect(readPairing(contract.pairing)).toEqual(contract.pairing);
    expect(readSession(contract.session)).toEqual(contract.session);
    expect(readCapabilities(contract.capabilities)).toEqual(contract.capabilities);
    for (const example of [
      contract.importQueued,
      contract.importRetrieving,
      contract.importReady,
      contract.importFailed,
    ]) {
      expect(readImport(example)).toEqual(example);
    }
    expect(readRefusal(contract.refusal)).toEqual(contract.refusal.error);
  });

  it('leaves out fields a newer companion added', () => {
    const health = { ...contract.health, mood: 'cheerful' };
    expect(readHealth(health)).toEqual(contract.health);
  });

  it.each([
    ['null', null],
    ['a list', []],
    ['another service', { ...contract.health, service: 'printer' }],
    ['no protocol', { service: 'transcriber-companion', version: '2.1.0' }],
    ['a protocol of the wrong type', { ...contract.health, protocol: '1' }],
  ])('refuses %s in place of health', (_name, value) => {
    expect(() => readHealth(value)).toThrow(UnexpectedAnswerError);
  });

  it.each(['', 'x'.repeat(41), 'is out of date, call 555-0100', '2.1.0\n'])(
    'refuses the version %j, which would be shown before anyone has connected',
    (version) => {
      for (const [read, example] of [
        [readHealth, contract.health],
        [readCapabilities, contract.capabilities],
      ] as const) {
        expect(() => read({ ...example, version })).toThrow(UnexpectedAnswerError);
        expect(read({ ...example, version: '2.2.0-rc.1+win' }).version).toBe('2.2.0-rc.1+win');
      }
    },
  );

  it.each(['', 'short', 'line\nbreak-line-break', 'spaces are not allowed', 'x'.repeat(300)])(
    'refuses the token %j, which could not go into a header',
    (token) => {
      expect(() => readSession({ ...contract.session, token })).toThrow(UnexpectedAnswerError);
    },
  );

  it('refuses statuses that do not add up', () => {
    const ready = contract.importReady;
    for (const broken of [
      { ...ready, state: 'dancing' },
      { ...ready, progress: { ...ready.progress, receivedBytes: -1 } },
      { ...ready, progress: { ...ready.progress, totalBytes: Number.POSITIVE_INFINITY } },
      { ...ready, audio: { ...ready.audio, extension: '../../evil' } },
      { ...ready, audio: { ...ready.audio, preparation: 'guessed' } },
      { ...ready, error: 'a sentence' },
    ]) {
      expect(() => readImport(broken)).toThrow(UnexpectedAnswerError);
    }
  });

  it('works out which side has to be updated', () => {
    const website = { current: 3, minimum: 2 };
    expect(compatibility({ current: 1, minimum: 1 }, website)).toBe('companion-outdated');
    expect(compatibility({ current: 2, minimum: 1 }, website)).toBe('compatible');
    expect(compatibility({ current: 3, minimum: 3 }, website)).toBe('compatible');
    expect(compatibility({ current: 5, minimum: 3 }, website)).toBe('compatible');
    expect(compatibility({ current: 5, minimum: 4 }, website)).toBe('website-outdated');
    expect(compatibility(contract.health.protocol)).toBe('compatible');
  });
});
