/**
 * Fades the transcript into the canvas over the 1rem above the chat floor, and
 * hides it behind the floor. Mount it inside a `data-chat-floor` element, whose
 * stacking context keeps it under the controls.
 */
export function ChatFloorFade() {
  return (
    <div
      aria-hidden
      data-chat-floor-fade
      // A paint, not a backdrop blur: a blur spreads a bubble's color past its
      // own edges, into the gutter and the row under the composer.
      // 1rem is the gap under the last message, so a chat at rest stays clear.
      // From md up the right 0.875rem is left to the transcript's scrollbar.
      className="pointer-events-none absolute -top-4 right-0 bottom-0 left-0 -z-10 bg-chat-canvas [mask-image:linear-gradient(transparent,rgb(0_0_0/0.16)_0.25rem,rgb(0_0_0/0.5)_0.5rem,rgb(0_0_0/0.84)_0.75rem,black_1rem)] md:right-3.5"
    >
      {/* Takes clicks where the paint is opaque, so none lands on a hidden link. */}
      <div className="pointer-events-auto absolute inset-x-0 top-4 bottom-0" />
    </div>
  );
}
