import { useSyncExternalStore } from "react";
import { VIEWER_ORIGINAL_MAX_BYTES } from "@rome/api-types/image-thumbnails";
import { isResizableSrc, thumbnailSrc } from "./asset-links";

/** The width a large picture shows at in the viewer until its original is asked for. */
export const VIEWER_LARGE_WIDTH = 2048;
/** The width a picture shows at while its original's size is being asked: the chat's own thumbnail. */
const WAITING_WIDTH = 900;

interface Entry {
  /** The original's size in bytes; null when the server did not say. */
  size?: number | null;
  /** A GIF or WebP, which may move: the viewer always shows its original. */
  animated?: boolean;
  /** The size being asked for. */
  pending?: Promise<void>;
  /** The guardian asked for the original, and it has loaded. */
  original?: boolean;
}

/** What the viewer shows for one picture. */
export interface ViewerSource {
  /** The address the viewer loads. */
  shown: string;
  /** The original is past `VIEWER_ORIGINAL_MAX_BYTES` and not shown yet. */
  large: boolean;
  /** The original's size in bytes, once known. */
  size: number | null;
  /** Whether the choice is made: false while the original's size is being asked. */
  known: boolean;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const snapshots = new Map<string, ViewerSource>();

function notify() {
  snapshots.clear();
  for (const listener of listeners) listener();
}

const ANIMATED_TYPES = new Set(["image/gif", "image/webp"]);

async function originalInfo(src: string): Promise<{ size: number | null; animated: boolean }> {
  try {
    const response = await fetch(src, { method: "HEAD", credentials: "same-origin" });
    if (!response.ok) return { size: null, animated: false };
    const length = Number(response.headers.get("Content-Length"));
    const type = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim() ?? "";
    return {
      size: Number.isFinite(length) && length > 0 ? length : null,
      animated: ANIMATED_TYPES.has(type),
    };
  } catch {
    return { size: null, animated: false };
  }
}

/**
 * Finds out how large the original of `src` is, once per address. Resolves
 * when it is known, or after `waitMs` when given, whichever comes first.
 * Only pictures the instance can resize are asked about: any other
 * address always shows as it is.
 */
export function resolveViewerSource(src: string, waitMs?: number): Promise<void> {
  if (!isResizableSrc(src)) return Promise.resolve();
  let entry = entries.get(src);
  if (!entry) {
    entry = {};
    entries.set(src, entry);
  }
  if (entry.size !== undefined) return Promise.resolve();
  const current = entry;
  current.pending ??= originalInfo(src).then(({ size, animated }) => {
    current.size = size;
    current.animated = animated;
    current.pending = undefined;
    notify();
  });
  if (waitMs === undefined) return current.pending;
  return Promise.race([current.pending, new Promise<void>((done) => setTimeout(done, waitMs))]);
}

/**
 * What the viewer shows for `src` now: its original, unless the original is
 * a still larger than `VIEWER_ORIGINAL_MAX_BYTES` and the guardian has not
 * asked for it. A GIF or WebP always shows its original, so it can move.
 * While the size is being asked, the chat's thumbnail stands in.
 */
export function viewerSourceOf(src: string): ViewerSource {
  const kept = snapshots.get(src);
  if (kept) return kept;
  const entry = entries.get(src);
  let source: ViewerSource;
  if (!isResizableSrc(src) || entry?.original) {
    source = { shown: src, large: false, size: entry?.size ?? null, known: true };
  } else if (entry === undefined || entry.size === undefined) {
    source = { shown: thumbnailSrc(src, WAITING_WIDTH), large: false, size: null, known: false };
  } else {
    const large = !entry.animated && (entry.size ?? 0) > VIEWER_ORIGINAL_MAX_BYTES;
    source = {
      shown: large ? thumbnailSrc(src, VIEWER_LARGE_WIDTH) : src,
      large,
      size: entry.size,
      known: true,
    };
  }
  snapshots.set(src, source);
  return source;
}

/** Loads the original of `src`, then makes the viewer show it. */
export async function showViewerOriginal(src: string): Promise<void> {
  const image = new Image();
  image.src = src;
  await image.decode().catch(() => {});
  const entry = entries.get(src) ?? {};
  entry.original = true;
  entries.set(src, entry);
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** `viewerSourceOf(src)`, kept current. */
export function useViewerSource(src: string): ViewerSource {
  return useSyncExternalStore(
    subscribe,
    () => viewerSourceOf(src),
    () => viewerSourceOf(src),
  );
}

/** Forgets every size and choice: test seam. */
export function resetViewerSources(): void {
  entries.clear();
  notify();
}
