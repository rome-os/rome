import * as ScrollAreaPrimitive from "@radix-ui/react-scroll-area";
import { type ComponentProps, type Ref, type UIEvent, useEffect, useRef } from "react";
import { cn } from "./cn.js";

/** How long the thumb stays after the last scroll, in ms. */
const LINGER = 900;
/** How long after a key, touch or wheel in the pane a scroll counts as the person's, in ms. */
const GESTURE = 1000;
/** How long after a finger lifts a scroll counts as the person's: a flick's momentum runs on. */
const FLICK = 3000;

export interface ScrollAreaProps extends ComponentProps<typeof ScrollAreaPrimitive.Root> {
  /** The element that scrolls. Focus, scroll position and scroll events live here. */
  viewportRef?: Ref<HTMLDivElement>;
  /** Classes for the element that scrolls, such as padding or `overscroll-contain`. */
  viewportClassName?: string;
  /** Props for the element that scrolls, such as `tabIndex`, `onScroll` or a `data-` attribute. */
  viewportProps?: Omit<ComponentProps<typeof ScrollAreaPrimitive.Viewport>, "ref" | "className"> & {
    [attribute: `data-${string}`]: string | undefined;
  };
}

/**
 * A pane with Rome's scrollbar: a rounded thumb with no track, inset from the
 * edge, that shows while the pointer is over the pane or the person scrolls
 * it, keyboard and touch included. A scroll the code makes does not show it.
 * It floats over the content, so the content keeps the same edge whether it
 * scrolls or not, and it looks the same on every platform. Wheel, touch and keyboard
 * scrolling are the browser's own. Built on Radix ScrollArea.
 *
 * Give the pane a height, as for any scroller. Content sits in a block that is
 * the viewport's only child.
 */
export function ScrollArea({
  className,
  children,
  viewportRef,
  viewportClassName,
  viewportProps,
  ...props
}: ScrollAreaProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const linger = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(linger.current), []);

  // Radix's hover mode reacts to the pointer only, so a scroll the person
  // makes with the keyboard or a touch shows the thumb too. A scroll the code
  // makes, such as following a streamed reply, does not.
  // Until when a scroll counts as the person's.
  const gestureUntil = useRef(-Infinity);
  const onGesture = (ms = GESTURE) => {
    gestureUntil.current = Math.max(gestureUntil.current, performance.now() + ms);
  };
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    viewportProps?.onScroll?.(event);
    const el = root.current;
    if (!el || performance.now() >= gestureUntil.current) return;
    el.dataset.scrolling = "";
    clearTimeout(linger.current);
    linger.current = setTimeout(() => delete el.dataset.scrolling, LINGER);
  };

  return (
    <ScrollAreaPrimitive.Root
      ref={root}
      data-slot="scroll-area"
      className={cn("group/scroll-area relative overflow-hidden", className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        {...viewportProps}
        onScroll={onScroll}
        onKeyDown={(event) => {
          onGesture();
          viewportProps?.onKeyDown?.(event);
        }}
        onTouchMove={(event) => {
          onGesture();
          viewportProps?.onTouchMove?.(event);
        }}
        // A flick keeps scrolling after the finger lifts. A tap, with no
        // drag before it, is not a scroll.
        onTouchEnd={(event) => {
          if (performance.now() < gestureUntil.current) onGesture(FLICK);
          viewportProps?.onTouchEnd?.(event);
        }}
        onWheel={(event) => {
          onGesture();
          viewportProps?.onWheel?.(event);
        }}
        ref={viewportRef}
        data-slot="scroll-area-viewport"
        // Radix wraps the content in a `display: table` block, which lets
        // wide content stretch the pane. A plain block keeps it to the width.
        className={cn("size-full rounded-[inherit] outline-none [&>div]:!block", viewportClassName)}
      >
        {children}
      </ScrollAreaPrimitive.Viewport>
      <ScrollBar />
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  );
}

/** A scroll area's scrollbar. `ScrollArea` draws the vertical one itself. */
export function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>) {
  return (
    <ScrollAreaPrimitive.ScrollAreaScrollbar
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      forceMount
      className={cn(
        "group/scrollbar z-10 flex touch-none p-1 select-none",
        "pointer-events-none opacity-0 transition-opacity duration-200 ease-out",
        "data-[state=visible]:pointer-events-auto data-[state=visible]:opacity-100",
        "group-data-[scrolling]/scroll-area:pointer-events-auto group-data-[scrolling]/scroll-area:opacity-100",
        orientation === "vertical" && "h-full w-3.5",
        orientation === "horizontal" && "h-3.5 flex-col",
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.ScrollAreaThumb
        data-slot="scroll-area-thumb"
        className={cn(
          "relative flex-1 rounded-full bg-foreground/20 forced-color-adjust-none",
          "transition-colors duration-200 group-hover/scrollbar:bg-foreground/35 active:bg-foreground/45",
        )}
      />
    </ScrollAreaPrimitive.ScrollAreaScrollbar>
  );
}
