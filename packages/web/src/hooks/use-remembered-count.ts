import { useEffect, useState } from "react";
import { readStoredJson, writeStoredJson } from "@/lib/stored-preference";

/** A placeholder longer than this fills any screen. */
const MAX_COUNT = 40;

function storageKey(key: string): string {
  return `rome.loading-count.${key}`;
}

/**
 * How many items a list's loading placeholder draws: as many as this browser
 * last showed there, or `fallback` before it has shown any. Pass `count` once
 * the list is known and `undefined` while it is not. Only the number is stored.
 */
export function useRememberedCount(
  key: string,
  count: number | undefined,
  fallback: number,
): number {
  const [remembered] = useState(() => {
    const stored = readStoredJson(storageKey(key));
    return typeof stored === "number" && Number.isInteger(stored) && stored >= 0
      ? Math.min(stored, MAX_COUNT)
      : fallback;
  });
  useEffect(() => {
    if (count !== undefined) writeStoredJson(storageKey(key), count);
  }, [key, count]);
  return count ?? remembered;
}
