import { type ReactNode, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";

/**
 * Steps an open picture to the one before or after it, by the arrow keys and
 * by buttons a phone can tap. It stops at the first and the last picture, as
 * the chat's picture viewer does, and shows nothing for a picture alone.
 */
export function ImageSteps({
  index,
  count,
  onStep,
  scope,
  children,
}: {
  /** The open picture's place among `count`, or -1 when it is not one of them. */
  index: number;
  count: number;
  onStep: (index: number) => void;
  /**
   * A selector for the pane around the picture that the keys belong to; the
   * picture's own frame when left out.
   */
  scope?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("files");
  const frame = useRef<HTMLDivElement>(null);
  const go = (delta: number) => {
    const next = index + delta;
    if (index >= 0 && next >= 0 && next < count) onStep(next);
  };

  const onKey = useRef<(event: KeyboardEvent) => void>(() => {});
  onKey.current = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
      return;
    // The pane may be one among others, so a key aimed at another pane is
    // left alone. One aimed inside the pane, at what holds it (the page
    // itself), or anywhere in a sheet around it steps the picture. A side
    // pane's hidden tabs stay mounted, inert, and take no keys.
    const target = event.target;
    const pane = scope ? frame.current?.closest(scope) : frame.current;
    if (!(target instanceof Element && pane) || pane.closest("[inert]")) return;
    const sheet = pane.closest('[role="dialog"]');
    if (!target.contains(pane) && !pane.contains(target) && !sheet?.contains(target)) return;
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    go(event.key === "ArrowLeft" ? -1 : 1);
  };
  const paging = count > 1 && index >= 0;
  useEffect(() => {
    if (!paging) return;
    const listener = (event: KeyboardEvent) => onKey.current(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [paging]);

  return (
    <div ref={frame} className="relative h-full">
      {children}
      {paging && (
        <>
          <IconButton
            label={t("view.previousImage")}
            icon={<ChevronLeft aria-hidden />}
            onClick={() => go(-1)}
            disabled={index === 0}
            className="absolute left-4 top-1/2 -translate-y-1/2 rounded-full border-border bg-surface shadow-sm"
          />
          <IconButton
            label={t("view.nextImage")}
            icon={<ChevronRight aria-hidden />}
            onClick={() => go(1)}
            disabled={index === count - 1}
            className="absolute right-4 top-1/2 -translate-y-1/2 rounded-full border-border bg-surface shadow-sm"
          />
        </>
      )}
    </div>
  );
}
