import { type UiScale, useUiScale } from "@rome-os/ui/ui-scale";
import { type CSSProperties, type RefCallback, useCallback, useState } from "react";
import { readStoredJson, writeStoredJson } from "@/lib/stored-preference";

/** How many heights a block remembers; the oldest goes first. */
const MAX_ITEMS = 20;

type Heights = [item: string, layout: string, height: number][];

/** What else sets a height: the window's width, and the UI scale, which sizes text and controls. */
function layoutAt(scale: UiScale): string {
  return `${window.innerWidth} ${scale}`;
}

function readHeights(key: string): Heights {
  const stored = readStoredJson(key);
  if (!Array.isArray(stored)) return [];
  return stored.filter(
    (entry): entry is Heights[number] =>
      Array.isArray(entry) &&
      typeof entry[0] === "string" &&
      typeof entry[1] === "string" &&
      Number.isFinite(entry[2]),
  );
}

/**
 * Holds a block's place at the height it last had for `item`, for content whose
 * length nothing else tells. `measure` goes on the loaded block and `placeholder` on
 * the one that stands in for it. A height from another window width or UI
 * scale does not count.
 */
export function useRememberedHeight(
  block: string,
  item: string,
): { measure: RefCallback<HTMLElement>; placeholder: CSSProperties | undefined } {
  const key = `rome.loading-height.${block}`;
  const scale = useUiScale();
  const [height] = useState(
    () =>
      readHeights(key).find(
        ([stored, layout]) => stored === item && layout === layoutAt(scale),
      )?.[2],
  );
  const measure = useCallback(
    (element: HTMLElement | null) => {
      if (!element || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() => {
        const now = Math.round(element.getBoundingClientRect().height);
        if (now === 0) return;
        const layout = layoutAt(scale);
        const others = readHeights(key).filter((entry) => entry[0] !== item || entry[1] !== layout);
        writeStoredJson(key, [[item, layout, now], ...others].slice(0, MAX_ITEMS));
      });
      observer.observe(element);
      return () => observer.disconnect();
    },
    [key, item, scale],
  );
  return {
    measure,
    placeholder: height === undefined ? undefined : { height, overflow: "hidden" },
  };
}
