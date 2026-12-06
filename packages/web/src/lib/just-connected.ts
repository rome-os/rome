// Which connection the OAuth callback just finished connecting, for the
// connection page it navigates to. Kept in memory: the callback and that page
// are one load of the dashboard, and a later load (a reload, or Back from
// another site) is not a connect that just finished.

const justConnected = new Set<string>();

/** The callback delivered a connect of `kind` and is moving to its page. */
export function markJustConnected(kind: string): void {
  justConnected.add(kind);
}

/** Whether a connect of `kind` just finished. Leaves the mark in place. */
export function isJustConnected(kind: string): boolean {
  return justConnected.has(kind);
}

/** Drop the mark once the connection page has read it. */
export function clearJustConnected(kind: string): void {
  justConnected.delete(kind);
}
