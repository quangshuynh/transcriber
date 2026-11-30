import { formatTimestamp } from '../lib/format/time';
import type { TranscriptGap } from '../lib/transcript/types';

interface TimelineBarProps {
  totalSec: number;
  processedSec: number;
  silentRanges: readonly [number, number][];
  gaps: readonly TranscriptGap[];
}

interface Span {
  kind: 'done' | 'silent' | 'failed';
  start: number;
  end: number;
}

/**
 * The recording as a horizontal strip: what has been transcribed, which stretches were skipped
 * as silence, which parts failed, and what is still to come. Every span is measured, not
 * animated.
 */
export function TimelineBar({ totalSec, processedSec, silentRanges, gaps }: TimelineBarProps) {
  if (!(totalSec > 0)) return null;
  const clamp = (value: number) => Math.min(totalSec, Math.max(0, value));
  const spans: Span[] = [{ kind: 'done', start: 0, end: clamp(processedSec) }];
  for (const [start, end] of silentRanges)
    spans.push({ kind: 'silent', start: clamp(start), end: clamp(end) });
  for (const gap of gaps)
    spans.push({ kind: 'failed', start: clamp(gap.start), end: clamp(gap.end) });

  const description = [
    `${formatTimestamp(processedSec)} of ${formatTimestamp(totalSec)} processed`,
    silentRanges.length > 0
      ? `${silentRanges.length} silent stretch${silentRanges.length === 1 ? '' : 'es'} skipped`
      : '',
    gaps.length > 0
      ? `${gaps.length} part${gaps.length === 1 ? '' : 's'} without a transcript`
      : '',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <div className="timeline" role="img" aria-label={`Recording timeline: ${description}.`}>
      <div className="timeline__track">
        {spans
          .filter((span) => span.end > span.start)
          .map((span, index) => (
            <span
              key={`${span.kind}-${index}`}
              className={`timeline__span timeline__span--${span.kind}`}
              style={{
                left: `${(span.start / totalSec) * 100}%`,
                width: `${Math.max(0.15, ((span.end - span.start) / totalSec) * 100)}%`,
              }}
            />
          ))}
      </div>
      <div className="timeline__scale tabular" aria-hidden="true">
        <span>{formatTimestamp(0)}</span>
        <span>{formatTimestamp(totalSec)}</span>
      </div>
    </div>
  );
}
