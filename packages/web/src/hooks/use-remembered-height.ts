import { type CSSProperties, type RefCallback, useCallback, useState } from "react";
import { readStoredJson, writeStoredJson } from "@/lib/stored-preference";

/** How many heights a block remembers; the oldest goes first. */
const MAX_ITEMS = 20;

type Heights = [item: string, layout: string, height: number][];

/** What else sets a height: the window's width, and touch, which makes text larger. */
function currentLayout(): string {
  const touch = window.matchMedia?.("(hover: none)").matches ?? false;
  return `${window.innerWidth}${touch ? " touch" : ""}`;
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
 * the one that stands in for it. A height from another window width, or from
 * the other of touch and mouse, does not count.
 */
export function useRememberedHeight(
  block: string,
  item: string,
): { measure: RefCallback<HTMLElement>; placeholder: CSSProperties | undefined } {
  const key = `rome.loading-height.${block}`;
  const [height] = useState(
    () =>
      readHeights(key).find(
        ([stored, layout]) => stored === item && layout === currentLayout(),
      )?.[2],
  );
  const measure = useCallback(
    (element: HTMLElement | null) => {
      if (!element || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(() => {
        const now = Math.round(element.getBoundingClientRect().height);
        if (now === 0) return;
        const layout = currentLayout();
        const others = readHeights(key).filter((entry) => entry[0] !== item || entry[1] !== layout);
        writeStoredJson(key, [[item, layout, now], ...others].slice(0, MAX_ITEMS));
      });
      observer.observe(element);
      return () => observer.disconnect();
    },
    [key, item],
  );
  return {
    measure,
    placeholder: height === undefined ? undefined : { height, overflow: "hidden" },
  };
}
