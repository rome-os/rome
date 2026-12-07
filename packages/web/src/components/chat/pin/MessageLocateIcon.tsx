import type { SVGProps } from "react";

/**
 * A message bubble with a dot inside: the place of a message in its chat.
 * Drawn on lucide's grid, so it sits with lucide icons, for Go to message on a
 * pin. lucide has no glyph for going back to a message, and the arrows near
 * one read as Reply.
 */
export function MessageLocateIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="10" r="1.1" fill="currentColor" />
    </svg>
  );
}
