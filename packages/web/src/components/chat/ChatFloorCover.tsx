import type { ReactNode } from "react";

/**
 * Hides the transcript below the composer. Mount it right after the composer,
 * around whatever sits under it, inside a `data-chat-floor` element that sets
 * its bottom padding as `--chat-floor-pb`.
 */
export function ChatFloorCover({ children }: { children?: ReactNode }) {
  return (
    <div className="relative">
      {/* Starts 1.25rem up behind the box, above its rounded corners, so the box
          hides the cover's edge and its glass softens it. The transcript is no
          wider than the box, so the cover needs only a little of the gutters,
          and from md up it stays clear of the scrollbar. */}
      <div
        aria-hidden
        data-chat-floor-cover
        className="pointer-events-auto absolute -inset-x-3 -top-5 -bottom-(--chat-floor-pb) -z-10 bg-chat-canvas md:-inset-x-2"
      />
      {children}
    </div>
  );
}
