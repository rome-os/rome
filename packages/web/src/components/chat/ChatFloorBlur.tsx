import { ProgressiveBlur } from "@/components/ui/progressive-blur";

/**
 * Pixels to keep clear between the floor and the last row's own 1rem margin, so
 * a chat at rest ends where `ChatFloorBlur` starts.
 */
export const CHAT_FLOOR_GAP = 16;

/**
 * The bottom counterpart of `ChatEdgeBlur`: messages blur into the canvas as
 * they scroll behind the chat floor. Mount it inside a `data-chat-floor`
 * element, whose stacking context keeps it under the controls.
 */
export function ChatFloorBlur() {
  return (
    // Starts 2rem above the composer, so a message is already soft when it
    // meets the box and the box's own glass shows no step. From md up the right
    // 0.875rem is left to the transcript's scrollbar.
    <div
      aria-hidden
      data-chat-floor-blur
      className="pointer-events-none absolute -top-8 right-0 bottom-0 left-0 -z-10 md:right-3.5"
    >
      {/* Ends inside the shortest composer. Blurred further down, a bubble's
          color would spread into the row below the box. */}
      <ProgressiveBlur direction="bottom" tint="var(--chat-canvas)" className="bottom-auto h-14" />
      {/* Fades the blur out before the scrollbar's strip cuts it off. */}
      <div className="absolute top-0 right-0 h-14 w-2.5 bg-linear-to-r from-transparent to-chat-canvas max-md:hidden" />
      <div className="absolute inset-x-0 top-14 bottom-0 bg-chat-canvas" />
      {/* Takes clicks from the composer's top edge down, so none lands on a
          message hidden there. */}
      <div className="pointer-events-auto absolute inset-x-0 top-8 bottom-0" />
    </div>
  );
}
