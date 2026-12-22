import { useCallback, useState, useSyncExternalStore } from "react";
import { type PaneResize, usePaneResize } from "./use-pane-resize";
import { readStored, writeStored } from "@/lib/stored-preference";

const WIDTH_KEY = "rome-sidebar-chats-width";
export const DEFAULT_CHAT_LIST_WIDTH = 256;
export const MIN_CHAT_LIST_WIDTH = 224;
export const MAX_CHAT_LIST_WIDTH = 480;
/** The most of the window the list may take, so the chat beside it stays usable. */
const MAX_WINDOW_SHARE = 0.4;

function readWidth(): number {
  const stored = Number(readStored(WIDTH_KEY));
  return Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_CHAT_LIST_WIDTH;
}

function subscribeToWindowResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

function windowMax(): number {
  return Math.max(
    DEFAULT_CHAT_LIST_WIDTH,
    Math.min(MAX_CHAT_LIST_WIDTH, Math.round(window.innerWidth * MAX_WINDOW_SHARE)),
  );
}

/**
 * The chat list's width in pixels, kept in this browser, and the edge that
 * changes it. A window too narrow for the kept width shows a narrower list
 * without changing what is kept.
 */
export function useChatListWidth(): { width: number; edge: PaneResize } {
  const [kept, setKept] = useState(readWidth);
  const max = useSyncExternalStore(subscribeToWindowResize, windowMax);
  const width = Math.max(MIN_CHAT_LIST_WIDTH, Math.min(max, kept));
  const save = useCallback((next: number) => writeStored(WIDTH_KEY, String(next)), []);
  const edge = usePaneResize({
    size: width,
    min: MIN_CHAT_LIST_WIDTH,
    max,
    onResize: setKept,
    onResizeEnd: save,
    onReset: () => {
      setKept(DEFAULT_CHAT_LIST_WIDTH);
      writeStored(WIDTH_KEY, null);
    },
  });
  return { width, edge };
}
