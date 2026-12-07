import { type RefObject, useLayoutEffect, useRef } from "react";
import { cn } from "./cn.js";

/** Gap between the thumb and the scroller's edges, in px. */
const INSET = 4;
/** The shortest the thumb gets, in px, so a long page still has something to grab. */
const MIN_THUMB = 32;
/** How long the thumb stays after the last scroll, in ms. */
const LINGER = 900;

export interface OverlayScrollbarProps {
  /** The element that scrolls vertically, or a ref to it. */
  scroller: RefObject<HTMLElement | null> | HTMLElement | null;
  className?: string;
}

/**
 * Rome's scrollbar: a rounded thumb with no track that floats over the right
 * edge of `scroller`, inset from it. It shows while the scroller scrolls or the
 * pointer is over it, widens under the pointer, and can be dragged. It takes no
 * width, so content keeps the same edge whether it scrolls or not.
 *
 * Mount it after the scroller, inside a positioned ancestor that also contains
 * it, usually as its next sibling: a ref is read once, when this mounts. For a
 * scroller that mounts later or is swapped, pass the element itself, held in
 * state. It hides the scroller's own scrollbar while mounted. Wheel, touch and keyboard scrolling stay the
 * browser's own.
 */
export function OverlayScrollbar({ scroller, className }: OverlayScrollbarProps) {
  const thumb = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);

  // A layout effect, so the scroller's own scrollbar never paints first.
  useLayoutEffect(() => {
    const pane = scroller && "current" in scroller ? scroller.current : scroller;
    paneRef.current = pane;
    const bar = thumb.current;
    if (!pane || !bar) return;
    // The kit stylesheet hides the scroller's own scrollbar while this is set.
    pane.setAttribute("data-overlay-scrollbar-host", "");
    let hide: ReturnType<typeof setTimeout> | undefined;
    let over = 0;

    const place = () => {
      const { scrollTop, scrollHeight, clientHeight } = pane;
      if (scrollHeight <= clientHeight + 1 || clientHeight === 0) {
        bar.dataset.hidden = "";
        return;
      }
      delete bar.dataset.hidden;
      // `top` and `right` count from the frame's padding box, inside its border.
      const parent = (bar.offsetParent as HTMLElement | null) ?? document.body;
      const frame = parent.getBoundingClientRect();
      const box = pane.getBoundingClientRect();
      const track = clientHeight - INSET * 2;
      const height = Math.max((clientHeight / scrollHeight) * track, MIN_THUMB);
      const top = (scrollTop / (scrollHeight - clientHeight)) * (track - height);
      bar.style.height = `${height}px`;
      bar.style.top = `${box.top - frame.top - parent.clientTop + pane.clientTop + INSET + top}px`;
      bar.style.right = `${frame.left + parent.clientLeft + parent.clientWidth - box.right + INSET}px`;
    };
    const show = () => {
      if (over > 0) bar.dataset.visible = "";
      else delete bar.dataset.visible;
    };
    const onScroll = () => {
      place();
      bar.dataset.scrolling = "";
      clearTimeout(hide);
      hide = setTimeout(() => delete bar.dataset.scrolling, LINGER);
    };
    const enter = () => {
      over += 1;
      show();
    };
    const leave = () => {
      over = Math.max(over - 1, 0);
      show();
    };

    place();
    pane.addEventListener("scroll", onScroll, { passive: true });
    for (const el of [pane, bar]) {
      el.addEventListener("pointerenter", enter);
      el.addEventListener("pointerleave", leave);
    }
    const resize = new ResizeObserver(place);
    const watch = () => {
      resize.disconnect();
      resize.observe(pane);
      for (const child of Array.from(pane.children)) resize.observe(child);
    };
    watch();
    const content = new MutationObserver(() => {
      watch();
      place();
    });
    content.observe(pane, { childList: true });
    return () => {
      clearTimeout(hide);
      pane.removeAttribute("data-overlay-scrollbar-host");
      // Detached from its scroller, the thumb hides until the next one.
      bar.dataset.hidden = "";
      delete bar.dataset.scrolling;
      delete bar.dataset.visible;
      pane.removeEventListener("scroll", onScroll);
      for (const el of [pane, bar]) {
        el.removeEventListener("pointerenter", enter);
        el.removeEventListener("pointerleave", leave);
      }
      resize.disconnect();
      content.disconnect();
    };
  }, [scroller]);

  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    const pane = paneRef.current;
    const bar = thumb.current;
    if (!pane || !bar || event.button !== 0) return;
    event.preventDefault();
    bar.setPointerCapture(event.pointerId);
    bar.dataset.dragging = "";
    const startY = event.clientY;
    const startTop = pane.scrollTop;
    const track = pane.clientHeight - INSET * 2 - bar.offsetHeight;
    const perPixel = (pane.scrollHeight - pane.clientHeight) / Math.max(track, 1);
    const move = (e: PointerEvent) => {
      pane.scrollTop = startTop + (e.clientY - startY) * perPixel;
    };
    const end = () => {
      delete bar.dataset.dragging;
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", end);
      bar.removeEventListener("pointercancel", end);
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", end);
    bar.addEventListener("pointercancel", end);
  };

  // The thumb sits outside the scroller, so a wheel over it would scroll
  // nothing. It passes the wheel on.
  const wheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const pane = paneRef.current;
    if (!pane) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pane.clientHeight : 1;
    pane.scrollBy({ top: event.deltaY * unit });
  };

  return (
    <div
      ref={thumb}
      aria-hidden
      data-slot="overlay-scrollbar"
      data-hidden=""
      onPointerDown={drag}
      onWheel={wheel}
      className={cn(
        "absolute z-10 w-1.5 touch-none rounded-full bg-foreground/20 opacity-0 forced-color-adjust-none",
        "transition-[opacity,width,background-color] duration-200 ease-out",
        "data-[visible]:opacity-100 data-[scrolling]:opacity-100 data-[dragging]:opacity-100",
        "hover:w-2 hover:bg-foreground/35 data-[dragging]:w-2 data-[dragging]:bg-foreground/45",
        "data-[hidden]:hidden",
        className,
      )}
    />
  );
}
