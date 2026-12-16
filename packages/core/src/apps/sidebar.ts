// The dashboard sidebar's pins, stored in order in one setting. Contract:
// docs/concepts/apps.md.
import type { SidebarPin } from "@rome/api-types/apps";

/** The setting that holds the dashboard sidebar's pins, in order. */
export const SIDEBAR_PINS_SETTING_KEY = "sidebarPins";

/** The pins in a stored `sidebarPins` value, in order. Entries that are not pins are skipped. */
export function sidebarPins(stored: unknown): SidebarPin[] {
  if (!Array.isArray(stored)) return [];
  return stored.filter(isSidebarPin).map(({ type, id }) => ({ type, id }));
}

/**
 * The stored `sidebarPins` value with the pin added, or removed. A new pin
 * goes at the end, and every other entry keeps its place. A value that is not
 * a list counts as empty.
 */
export function withPin(stored: unknown, pin: SidebarPin, pinned: boolean): unknown[] {
  const entries = Array.isArray(stored) ? stored : [];
  const isThisPin = (entry: unknown) =>
    isSidebarPin(entry) && entry.type === pin.type && entry.id === pin.id;
  if (pinned && entries.some(isThisPin)) return entries;
  const others = entries.filter((entry) => !isThisPin(entry));
  return pinned ? [...others, { type: pin.type, id: pin.id }] : others;
}

function isSidebarPin(entry: unknown): entry is SidebarPin {
  if (typeof entry !== "object" || entry === null) return false;
  const pin = entry as Record<string, unknown>;
  return (pin.type === "app" || pin.type === "builtin") && typeof pin.id === "string";
}
