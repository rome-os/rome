import { useEffect } from "react";

// Every part of this page that a reload would cut short: attachments not sent
// yet, an upload on its way, dictation under way. While any holds, a newer
// Rome waits for the guardian's own reload instead of loading itself in.
const holders = new Set<symbol>();

/** Holds reloads off until the returned release is called. */
export function holdReload(): () => void {
  const holder = Symbol("reload hold");
  holders.add(holder);
  return () => {
    holders.delete(holder);
  };
}

/** Whether any part of this page holds reloads off. */
export function isReloadHeld(): boolean {
  return holders.size > 0;
}

/** Holds reloads off for as long as `active` holds and the caller is mounted. */
export function useHoldReload(active: boolean): void {
  useEffect(() => (active ? holdReload() : undefined), [active]);
}
