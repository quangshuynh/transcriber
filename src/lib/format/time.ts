export interface TimestampOptions {
  /** Include milliseconds, e.g. 00:01:02.345. */
  milliseconds?: boolean;
  /** Separator before milliseconds. SRT uses a comma, WebVTT a period. */
  millisecondSeparator?: '.' | ',';
  /** Always print the hours field, even when zero. Defaults to true. */
  alwaysHours?: boolean;
}

/**
 * Formats seconds as HH:MM:SS (optionally with milliseconds). Values are clamped at zero and
 * rounded to the nearest millisecond before splitting into fields, so 59.9996 s becomes
 * 00:01:00.000 rather than 00:00:59.1000. Hours are not wrapped at 24.
 */
export function formatTimestamp(seconds: number, options: TimestampOptions = {}): string {
  const { milliseconds = false, millisecondSeparator = '.', alwaysHours = true } = options;
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  let totalMs = Math.round(safe * 1000);
  if (!milliseconds) {
    // Truncate to whole seconds so a timestamp never points after the speech it labels.
    totalMs = Math.floor(totalMs / 1000) * 1000;
  }
  const hours = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
  const secs = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;

  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  const base = alwaysHours || hours > 0 ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
  return milliseconds ? `${base}${millisecondSeparator}${String(ms).padStart(3, '0')}` : base;
}

/** Human-readable duration such as "1 h 24 min", "3 min 05 s", or "42 s". */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return 'Unknown';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, '0')} min`;
  if (minutes > 0) return `${minutes} min ${String(secs).padStart(2, '0')} s`;
  return `${secs} s`;
}
