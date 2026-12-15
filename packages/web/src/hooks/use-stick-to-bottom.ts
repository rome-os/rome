import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { findScrollableYAncestor } from "@/lib/scroll-container";

// A reusable "keep the viewport pinned to the bottom" hook, written for chat /
// log surfaces where content grows (streaming text, async images, resizing
// composers) faster than React re-renders.
//
// Why a hook and not a one-off effect: the failure mode that plagues hand-rolled
// auto-scroll is treating "am I at the bottom?" as a boolean that only updates
// on `scroll` events. Content growing taller does NOT fire a scroll event, so
// that boolean goes stale and the view silently stops following. The fix is a
// ResizeObserver on the content: every height change re-pins while the user is
// stuck, and an actual user scroll away is the only thing that releases the pin.
//
// Scroller-agnostic by design. Attach `contentRef` to the growing content and
// the hook finds the element that ACTUALLY scrolls it — whether that's a nested
// `overflow:auto` container (e.g. a grid cell) or the window/document. It
// resolves that the same way `scrollIntoView` does: the nearest ancestor that
// both permits vertical scroll AND currently overflows (so a styled-but-not-
// overflowing wrapper is skipped in favour of the real bounded scroller above
// it). Pass `scrollRef` to name the container explicitly and skip detection.

/**
 * Dispatched (bubbling) from inside the content by a control that is about to
 * resize or scroll it on the reader's behalf and keeps the reading position
 * itself, such as a jump to an earlier message. While it settles, the hook
 * neither re-pins nor snaps back to the bottom. When it has settled, the view
 * is pinned again only if it ended at the bottom.
 */
export const HOLD_STICK_EVENT = "rome:hold-stick";

export interface UseStickToBottomOptions {
  /** Whether to begin pinned to the bottom. Default true. */
  initialStuck?: boolean;
  /** While covered by another transcript, keep position and stickiness intent unchanged. */
  paused?: RefObject<boolean>;
}

export interface UseStickToBottom {
  /** Optional: attach to the scroll container to skip ancestor detection. */
  scrollRef: (node: HTMLElement | null) => void;
  /** Attach to the element whose height changes (wraps the growing content). */
  contentRef: (node: HTMLElement | null) => void;
  /**
   * Optional: attach to a spacer below the content that keeps its last row
   * clear of something floating over the scroller, such as a composer. Its
   * resizes keep a pinned view at the bottom, as the content's do.
   */
  spacerRef: (node: HTMLElement | null) => void;
  /** True while the viewport is within `STUCK_THRESHOLD_PX` of the bottom. */
  isAtBottom: boolean;
  /** Jump to the bottom and re-engage stickiness (e.g. on send / session switch). */
  scrollToBottom: (behavior?: ScrollBehavior) => void;
}

/** How far the viewport's bottom edge sits above the content's bottom edge. */
export function distanceToBottom(metrics: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}): number {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
}

function readMetrics(scroller: HTMLElement | Window) {
  if (scroller === window) {
    return {
      scrollTop: window.scrollY,
      scrollHeight: document.documentElement.scrollHeight,
      clientHeight: window.innerHeight,
    };
  }
  const el = scroller as HTMLElement;
  return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
}

/**
 * Whether the view stays pinned after a scroll that follows a user gesture.
 * Reaching the bottom pins it, and only moving up releases it. A downward
 * nudge short of the bottom keeps the current state: the browser makes those
 * when content grows under a gesture that was not a scroll, such as the Enter
 * or click that sends a message.
 */
export function pinnedAfterUserScroll(scroll: {
  stuck: boolean;
  atBottom: boolean;
  movedUp: boolean;
}): boolean {
  if (scroll.atBottom) return true;
  return scroll.movedUp ? false : scroll.stuck;
}

// How long after a real user gesture (wheel/touch/pointer/key) a resulting
// scroll still counts as "the user scrolling". Outside this window a scroll is
// treated as programmatic (autofocus, .scrollIntoView, our own pin).
const USER_INTENT_WINDOW_MS = 300;

// Distance from the bottom (px) that still counts as "stuck".
const STUCK_THRESHOLD_PX = 96;

export function useStickToBottom({
  initialStuck = true,
  paused,
}: UseStickToBottomOptions = {}): UseStickToBottom {
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const [isAtBottom, setIsAtBottom] = useState(initialStuck);
  const [contentEl, setContentEl] = useState<HTMLElement | null>(null);
  const explicitScrollRef = useRef<HTMLElement | null>(null);
  const [explicitScrollEl, setExplicitScrollEl] = useState<HTMLElement | null>(null);
  // Stickiness intent, read inside the ResizeObserver without re-subscribing.
  const stuckRef = useRef(initialStuck);
  // Set by real user gestures; lets the scroll handler tell a deliberate
  // scroll-away (release the pin) from a programmatic one like an interactive
  // component autofocusing an input mid-card (which must NOT release the pin).
  const lastUserGestureRef = useRef(0);
  // True while a control holds the position (see HOLD_STICK_EVENT).
  const holdRef = useRef(false);

  const scrollRef = useCallback((node: HTMLElement | null) => {
    explicitScrollRef.current = node;
    setExplicitScrollEl(node);
  }, []);
  const contentRef = useCallback((node: HTMLElement | null) => setContentEl(node), []);
  const [spacerEl, setSpacerEl] = useState<HTMLElement | null>(null);
  const spacerRef = useCallback((node: HTMLElement | null) => setSpacerEl(node), []);

  // The element (or window) that actually scrolls `contentEl`, resolved lazily:
  // a container only becomes the scroller once its content overflows, so this is
  // re-evaluated at every read rather than cached.
  const resolveScroller = useCallback((): HTMLElement | Window => {
    if (explicitScrollRef.current) return explicitScrollRef.current;
    if (!contentEl) return window;
    return (findScrollableYAncestor(contentEl) as HTMLElement | null) ?? window;
  }, [contentEl]);

  const jumpToBottom = useCallback(
    (behavior: ScrollBehavior) => {
      if (pausedRef.current?.current) return;
      const scroller = resolveScroller();
      if (scroller === window) {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior });
      } else {
        const el = scroller as HTMLElement;
        el.scrollTo({ top: el.scrollHeight, behavior });
      }
    },
    [resolveScroller],
  );

  const setStuck = useCallback((value: boolean) => {
    stuckRef.current = value;
    setIsAtBottom(value);
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
      if (pausedRef.current?.current) return;
      setStuck(true);
      jumpToBottom(behavior);
    },
    [jumpToBottom, setStuck],
  );

  // Record real user gestures so the scroll handler can distinguish a deliberate
  // scroll from a programmatic one. Capture + passive so we see them before any
  // app component can stop propagation. performance.now() is fine in app code.
  useEffect(() => {
    const mark = () => {
      lastUserGestureRef.current = performance.now();
    };
    const opts = { capture: true, passive: true } as const;
    window.addEventListener("wheel", mark, opts);
    window.addEventListener("touchstart", mark, opts);
    window.addEventListener("touchmove", mark, opts);
    window.addEventListener("pointerdown", mark, opts);
    window.addEventListener("keydown", mark, { capture: true });
    return () => {
      window.removeEventListener("wheel", mark, opts);
      window.removeEventListener("touchstart", mark, opts);
      window.removeEventListener("touchmove", mark, opts);
      window.removeEventListener("pointerdown", mark, opts);
      window.removeEventListener("keydown", mark, { capture: true });
    };
  }, []);

  // Intent tracking. One capture-phase listener on `document` sees scroll from
  // ANY scroller: viewport scroll fires on `document`, a nested container's
  // scroll fires on the element (scroll doesn't bubble, but capture still sees
  // it). We only react to the scroller that owns our content, so an unrelated
  // list scrolling elsewhere doesn't toggle our pin.
  useEffect(() => {
    let lastScrollTop: number | null = null;
    const handleScroll = (event: Event) => {
      const scroller = resolveScroller();
      const isOurs =
        scroller === window
          ? event.target === document ||
            event.target === document.documentElement ||
            event.target === document.body
          : event.target === scroller;
      if (!isOurs) return;
      const metrics = readMetrics(scroller);
      const atBottom = distanceToBottom(metrics) <= STUCK_THRESHOLD_PX;
      const movedUp = lastScrollTop !== null && metrics.scrollTop < lastScrollTop - 0.5;
      lastScrollTop = metrics.scrollTop;
      // The control that holds the position moves the scroller itself.
      if (holdRef.current || pausedRef.current?.current) return;
      const userDriven = performance.now() - lastUserGestureRef.current <= USER_INTENT_WINDOW_MS;
      if (userDriven) {
        // The user is scrolling: they may release the pin or scroll back to re-engage.
        const stuck = pinnedAfterUserScroll({ stuck: stuckRef.current, atBottom, movedUp });
        setStuck(stuck);
        if (stuck && !atBottom) jumpToBottom("auto");
      } else if (stuckRef.current && !atBottom) {
        // Programmatic drift while stuck (e.g. a component autofocused an input,
        // or our own pin landed a hair short) — snap back instead of releasing.
        jumpToBottom("auto");
      }
    };
    document.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", handleScroll, { capture: true });
  }, [resolveScroller, setStuck, jumpToBottom]);

  // The core fix: re-pin on every content resize while stuck. Height changes
  // don't emit scroll events, so this is what keeps the view glued to the
  // bottom through streaming, late-loading media, and composer growth. The RO
  // also fires once on observe, which pins the initial layout. It runs after
  // layout and before paint, so there is no visible lag.
  //
  // A named scroller is observed too: when it shrinks, as it does when an
  // on-screen keyboard opens under a chat, its scrollTop stays put and the
  // newest content drops below its visible bottom without any scroll event.
  //
  // A spacer is observed here too, not followed by its owner, so a control's
  // hold covers it: a jump that also shrinks the spacer, as closing a pinned
  // message does, must not be pulled back to the bottom.
  useEffect(() => {
    if (!contentEl && !explicitScrollEl && !spacerEl) return;
    const observer = new ResizeObserver(() => {
      if (stuckRef.current && !holdRef.current) jumpToBottom("auto");
    });
    if (contentEl) observer.observe(contentEl);
    if (explicitScrollEl) observer.observe(explicitScrollEl);
    if (spacerEl) observer.observe(spacerEl);
    return () => observer.disconnect();
  }, [contentEl, explicitScrollEl, spacerEl, jumpToBottom]);

  // A control holds the position for two frames, long enough for its layout
  // change and the correction it makes to land; then the pin follows where the
  // view ended up.
  useEffect(() => {
    if (!contentEl) return;
    const hold = () => {
      holdRef.current = true;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          holdRef.current = false;
          setStuck(distanceToBottom(readMetrics(resolveScroller())) <= STUCK_THRESHOLD_PX);
        }),
      );
    };
    contentEl.addEventListener(HOLD_STICK_EVENT, hold);
    return () => contentEl.removeEventListener(HOLD_STICK_EVENT, hold);
  }, [contentEl, resolveScroller, setStuck]);

  return { scrollRef, contentRef, spacerRef, isAtBottom, scrollToBottom };
}
