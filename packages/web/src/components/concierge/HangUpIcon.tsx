/** A handset laid down: hanging up a call. The icon set has only a handset struck through. */
export function HangUpIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={className}>
      <path d="M12 8.6c-3.6 0-7 1-9.5 2.9-.9.7-1.3 1.7-1.1 2.8l.3 1.7c.2 1 1.1 1.6 2.1 1.4l2.7-.6c.8-.2 1.4-.9 1.4-1.7v-1.8c1.3-.4 2.7-.6 4.1-.6s2.8.2 4.1.6v1.8c0 .8.6 1.5 1.4 1.7l2.7.6c1 .2 1.9-.4 2.1-1.4l.3-1.7c.2-1.1-.2-2.1-1.1-2.8C19 9.6 15.6 8.6 12 8.6z" />
    </svg>
  );
}
