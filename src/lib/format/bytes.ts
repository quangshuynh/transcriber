const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/**
 * Formats a byte count with decimal (SI) units, matching how download sizes are usually
 * published: 1 KB = 1,000 bytes. Uses up to three significant digits.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown size';
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const rounded = Number(value.toFixed(digits));
  // Rounding can push 999.95 KB to "1000 KB"; promote to the next unit instead.
  if (rounded >= 1000 && unit < UNITS.length - 1) {
    return `${Number((rounded / 1000).toFixed(2))} ${UNITS[unit + 1]}`;
  }
  return `${rounded} ${UNITS[unit]}`;
}
