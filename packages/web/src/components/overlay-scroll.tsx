import { type ComponentProps, type Ref, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

/** Gap between the thumb and the pane's edges, in px. */
const INSET = 4;
/** The shortest the thumb gets, in px, so a long page still has something to grab. */
const MIN_THUMB = 32;
/** How long the thumb stays after the last scroll, in ms. */
const LINGER = 900;

/**
 * A vertical scroller whose scrollbar floats over its content: a rounded thumb
 * with no track, inset from the edge, that appears while the pane scrolls or the
 * pointer is over it and fades out otherwise. It takes no width, so content
 * keeps the same edge whether it scrolls or not. The thumb can be dragged;
 * wheel, touch and keyboard scrolling stay the browser's own.
 */
export function OverlayScroll({
  className,
  scrollerRef,
  children,
  ...props
}: ComponentProps<"div"> & { scrollerRef?: Ref<HTMLDivElement> }) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const thumb = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const pane = scroller.current;
    const bar = thumb.current;
    if (!pane || !bar) return;
    let hide: ReturnType<typeof setTimeout> | undefined;

    const place = () => {
      const { scrollTop, scrollHeight, clientHeight } = pane;
      const track = clientHeight - INSET * 2;
      if (scrollHeight <= clientHeight + 1) {
        bar.dataset.hidden = "";
        return;
      }
      delete bar.dataset.hidden;
      const height = Math.max((clientHeight / scrollHeight) * track, MIN_THUMB);
      const top = (scrollTop / (scrollHeight - clientHeight)) * (track - height);
      bar.style.height = `${height}px`;
      bar.style.transform = `translateY(${INSET + top}px)`;
    };
    const onScroll = () => {
      place();
      bar.dataset.active = "";
      clearTimeout(hide);
      hide = setTimeout(() => delete bar.dataset.active, LINGER);
    };

    place();
    pane.addEventListener("scroll", onScroll, { passive: true });
    const resize = new ResizeObserver(place);
    resize.observe(pane);
    for (const child of Array.from(pane.children)) resize.observe(child);
    const content = new MutationObserver(() => {
      resize.disconnect();
      resize.observe(pane);
      for (const child of Array.from(pane.children)) resize.observe(child);
      place();
    });
    content.observe(pane, { childList: true });
    return () => {
      clearTimeout(hide);
      pane.removeEventListener("scroll", onScroll);
      resize.disconnect();
      content.disconnect();
    };
  }, []);

  const drag = (event: React.PointerEvent<HTMLDivElement>) => {
    const pane = scroller.current;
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

  // The thumb sits beside the pane, not inside it, so a wheel over it would
  // scroll nothing. It passes the wheel on.
  const wheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const unit =
      event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? (scroller.current?.clientHeight ?? 0)
          : 1;
    scroller.current?.scrollBy({ top: event.deltaY * unit });
  };

  return (
    <div className={cn("group/overlay-scroll relative flex min-h-0 flex-col", className)}>
      <div
        {...props}
        ref={(node) => {
          scroller.current = node;
          if (typeof scrollerRef === "function") scrollerRef(node);
          else if (scrollerRef) scrollerRef.current = node;
        }}
        className="relative min-h-0 flex-1 overflow-y-auto outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {children}
      </div>
      <div
        ref={thumb}
        aria-hidden
        data-slot="overlay-scroll-thumb"
        onPointerDown={drag}
        onWheel={wheel}
        className={cn(
          "absolute top-0 right-1 w-1.5 touch-none rounded-full bg-foreground/20 opacity-0 forced-colors:bg-[CanvasText]",
          "transition-[opacity,width,background-color] duration-200 ease-out",
          "group-hover/overlay-scroll:opacity-100 data-[active]:opacity-100 data-[dragging]:opacity-100",
          "hover:w-2 hover:bg-foreground/35 data-[dragging]:w-2 data-[dragging]:bg-foreground/45",
          "data-[hidden]:hidden",
        )}
      />
    </div>
  );
}
