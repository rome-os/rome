import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * Hides the transcript below the composer. Mount it right after the composer,
 * as the last thing in a `data-chat-floor` element, around whatever sits under
 * the composer. `className` sets the floor's bottom padding.
 */
export function ChatFloorCover({
  className,
  children,
}: {
  className: string;
  children?: ReactNode;
}) {
  return (
    <div className={cn("relative flow-root", className)}>
      {/* Starts 1.25rem up behind the box, above its rounded corners, so the box
          hides the cover's edge and its glass softens it. The transcript is no
          wider than the box, so the cover needs only a little of the gutters,
          and from md up it stays clear of the scrollbar. */}
      <div
        aria-hidden
        data-chat-floor-cover
        className="pointer-events-auto absolute -inset-x-3 -top-5 bottom-0 -z-10 bg-chat-canvas md:-inset-x-2"
      />
      {children}
    </div>
  );
}
