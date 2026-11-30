interface ProgressBarProps {
  /** 0 to 1, or null for activity whose total is unknown. */
  value: number | null;
  label: string;
  /** Text read by screen readers instead of the percentage, e.g. "23 MB of 77 MB". */
  valueText?: string;
}

/** Determinate progress only moves with measured work; unknown totals show no fake percentage. */
export function ProgressBar({ value, label, valueText }: ProgressBarProps) {
  const percent = value === null ? null : Math.round(Math.min(1, Math.max(0, value)) * 1000) / 10;
  return (
    <div
      className="progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent !== null ? { 'aria-valuenow': percent } : {})}
      {...(valueText ? { 'aria-valuetext': valueText } : {})}
      data-indeterminate={percent === null || undefined}
    >
      <div
        className="progress__fill"
        style={{ width: percent === null ? undefined : `${percent}%` }}
      />
    </div>
  );
}
