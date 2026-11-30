import { describe, expect, it } from 'vitest';
import { formatBytes } from './bytes';
import { formatDuration, formatTimestamp } from './time';

describe('formatBytes', () => {
  it('formats small and large sizes with decimal units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(999)).toBe('999 B');
    expect(formatBytes(1500)).toBe('1.5 KB');
    expect(formatBytes(48_200_000)).toBe('48.2 MB');
    expect(formatBytes(1_234_567_890)).toBe('1.23 GB');
    expect(formatBytes(6_400_000_000_000)).toBe('6.4 TB');
  });

  it('promotes values that round up to the next unit', () => {
    expect(formatBytes(999_999)).toBe('1 MB');
  });

  it('handles invalid input', () => {
    expect(formatBytes(-1)).toBe('Unknown size');
    expect(formatBytes(Number.NaN)).toBe('Unknown size');
  });
});

describe('formatTimestamp', () => {
  it('formats hours, minutes and seconds', () => {
    expect(formatTimestamp(0)).toBe('00:00:00');
    expect(formatTimestamp(15.9)).toBe('00:00:15');
    expect(formatTimestamp(5076)).toBe('01:24:36');
  });

  it('does not wrap long recordings at 24 hours', () => {
    expect(formatTimestamp(27 * 3600 + 5)).toBe('27:00:05');
  });

  it('formats milliseconds for subtitles', () => {
    expect(formatTimestamp(61.2345, { milliseconds: true })).toBe('00:01:01.235');
    expect(formatTimestamp(61.2345, { milliseconds: true, millisecondSeparator: ',' })).toBe(
      '00:01:01,235',
    );
  });

  it('rounds milliseconds without producing invalid fields', () => {
    expect(formatTimestamp(59.9996, { milliseconds: true })).toBe('00:01:00.000');
  });

  it('can omit zero hours', () => {
    expect(formatTimestamp(75, { alwaysHours: false })).toBe('01:15');
    expect(formatTimestamp(3675, { alwaysHours: false })).toBe('01:01:15');
  });

  it('clamps negative and non-finite values to zero', () => {
    expect(formatTimestamp(-3)).toBe('00:00:00');
    expect(formatTimestamp(Number.POSITIVE_INFINITY)).toBe('00:00:00');
  });
});

describe('formatDuration', () => {
  it('chooses a readable granularity', () => {
    expect(formatDuration(42)).toBe('42 s');
    expect(formatDuration(185)).toBe('3 min 05 s');
    expect(formatDuration(5076)).toBe('1 h 24 min');
  });
});
