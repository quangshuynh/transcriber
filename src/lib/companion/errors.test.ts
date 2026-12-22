import { describe, expect, it } from 'vitest';
import contract from '../../../companion/tests/contract.json';
import {
  EXPLAINED_CODES,
  companionRequired,
  describeCompanionFailure,
  needsConnection,
} from './errors';

const failure = (code: string, message = 'In its own words.', retryable = false) => ({
  code,
  message,
  retryable,
});

describe('companion errors', () => {
  it('has words of its own for every error of the companion', () => {
    expect(EXPLAINED_CODES).toEqual(expect.arrayContaining(contract.errorCodes));
    for (const code of contract.errorCodes) {
      const info = describeCompanionFailure(failure(code));
      expect(info.code).toBe(`companion-${code}`);
      expect(info.message).toMatch(/^[A-Z].*\.$/);
      expect(info.message).not.toContain('In its own words');
      if (info.hint) expect(info.hint).toMatch(/\.$/);
    }
  });

  it("falls back to the companion's words for codes it does not know", () => {
    const info = describeCompanionFailure(failure('solar-flare', 'The sun\u202e\n is too loud.'));
    expect(info).toEqual({
      code: 'companion-solar-flare',
      message: 'The sun is too loud.',
      retryable: false,
    });
    expect(describeCompanionFailure(failure('constructor')).message).toBe('In its own words.');
    expect(describeCompanionFailure(failure('silence', '')).message).toMatch(/could not import/);
    expect(describeCompanionFailure(failure('novel', 'x'.repeat(4000))).message).toHaveLength(300);
  });

  it('says how large media may be, when that is known', () => {
    const info = describeCompanionFailure(failure('file-too-large'), { maxFileBytes: 4e9 });
    expect(info.message).toBe("This media is larger than the companion's limit (4 GB).");
  });

  it('knows which failures connecting again can solve', () => {
    expect(needsConnection(companionRequired('Internet Archive'))).toBe(true);
    expect(needsConnection(describeCompanionFailure(failure('no-answer')))).toBe(true);
    expect(needsConnection(describeCompanionFailure(failure('not-paired')))).toBe(true);
    expect(needsConnection(describeCompanionFailure(failure('unavailable')))).toBe(false);
    expect(needsConnection(null)).toBe(false);
  });

  it('lets a retry start over when the companion lost the media', () => {
    expect(describeCompanionFailure(failure('not-found')).retryable).toBe(true);
    expect(describeCompanionFailure(failure('not-paired')).retryable).toBe(true);
    expect(describeCompanionFailure(failure('protected')).retryable).toBe(false);
    expect(describeCompanionFailure(failure('interrupted', '', true)).retryable).toBe(true);
  });
});
