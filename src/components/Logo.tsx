/** The Transcriber mark: three waveform strokes turning into three lines of text. */
export function Logo({ size = 24 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className="logo-mark"
    >
      <rect width="32" height="32" rx="7" fill="var(--color-primary)" />
      <path
        d="M7 11.5v9M10.5 8.5v15M14 12.5v7"
        stroke="var(--color-on-primary)"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <path
        d="M18.5 11h6.5M18.5 16h6.5M18.5 21h4"
        stroke="var(--color-on-primary)"
        strokeOpacity="0.6"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}
