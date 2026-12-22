import { formatTimestamp } from "@rome-os/ui/timestamp";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * When a chat last moved, short enough for the end of its row: "now", "2m",
 * "3h", "5d", then the date from a week on, "Dec 8", with the year when it is
 * not this one. A week is also when a chat goes to Older. Null without a time.
 */
export function formatChatActivityTime(
  value: string | undefined,
  { now, locale, timeZone }: { now: number; locale: string; timeZone: string },
): string | null {
  const at = value ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(at)) return null;
  // A server clock ahead of this device's reads as now.
  const elapsed = Math.max(now - at, 0);
  if (elapsed < MINUTE) {
    return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "second");
  }
  if (elapsed < 7 * DAY) {
    const [unit, size] =
      elapsed < HOUR
        ? (["minute", MINUTE] as const)
        : elapsed < DAY
          ? (["hour", HOUR] as const)
          : (["day", DAY] as const);
    return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
      Math.floor(elapsed / size),
    );
  }
  const yearOf = (ms: number) =>
    formatTimestamp(ms, { format: { year: "numeric" }, locale, timeZone });
  return formatTimestamp(at, {
    format: {
      month: "short",
      day: "numeric",
      ...(yearOf(at) === yearOf(now) ? {} : { year: "numeric" }),
    },
    locale,
    timeZone,
  });
}
