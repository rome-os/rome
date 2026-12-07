import * as ScrollAreaPrimitive from "@radix-ui/react-scroll-area";
import type { ComponentProps, Ref } from "react";
import { cn } from "./cn.js";

export interface ScrollAreaProps extends ComponentProps<typeof ScrollAreaPrimitive.Root> {
  /** The element that scrolls. Focus, scroll position and scroll events live here. */
  viewportRef?: Ref<HTMLDivElement>;
  /** Classes for the element that scrolls, such as padding or `overscroll-contain`. */
  viewportClassName?: string;
  /** Props for the element that scrolls, such as `tabIndex` or `onScroll`. */
  viewportProps?: Omit<ComponentProps<typeof ScrollAreaPrimitive.Viewport>, "ref" | "className">;
}

/**
 * A pane with Rome's scrollbar: a rounded thumb with no track, inset from the
 * edge, that shows while the pointer is over the pane or it scrolls. It floats
 * over the content, so the content keeps the same edge whether it scrolls or
 * not, and it looks the same on every platform. Wheel, touch and keyboard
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
  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn("relative overflow-hidden", className)}
      {...props}
    >
      <ScrollAreaPrimitive.Viewport
        {...viewportProps}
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
        "transition-opacity duration-200 ease-out data-[state=hidden]:pointer-events-none data-[state=hidden]:opacity-0",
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
