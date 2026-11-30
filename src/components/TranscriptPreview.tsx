import { formatTimestamp } from '../lib/format/time';
import { stripUnsafeCharacters } from '../lib/text/sanitize';
import type { JobState } from '../state/job';

interface TranscriptPreviewProps {
  job: JobState;
}

/** Read-only, progressively updated transcript with timestamps. */
export function TranscriptPreview({ job }: TranscriptPreviewProps) {
  const empty = job.segments.length === 0 && !job.partial;
  return (
    <div className="transcript-preview" aria-live="off" data-testid="transcript">
      {empty ? (
        <p className="field-hint">
          {job.status === 'running' || job.status === 'preparing'
            ? 'The transcript appears here as each part of the recording is processed.'
            : 'No speech has been transcribed yet.'}
        </p>
      ) : null}
      {job.segments.map((segment) => (
        <p key={segment.id} className="transcript-line">
          <span className="transcript-line__time tabular">{formatTimestamp(segment.start)}</span>
          <span className="transcript-line__text">{stripUnsafeCharacters(segment.text)}</span>
        </p>
      ))}
      {job.partial && job.partial.text.trim() ? (
        <p className="transcript-line transcript-line--partial" aria-hidden="true">
          <span className="transcript-line__time tabular">
            {formatTimestamp(job.partial.startSec)}
          </span>
          <span className="transcript-line__text">{stripUnsafeCharacters(job.partial.text)}</span>
        </p>
      ) : null}
    </div>
  );
}
