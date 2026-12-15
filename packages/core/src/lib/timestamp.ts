/**
 * A stored time in milliseconds: a Date, or a number in unix seconds or
 * milliseconds, as SQLite hands back a time column read as a number.
 */
export function timestampToMillis(value: Date | number): number {
  if (value instanceof Date) return value.getTime();
  return value > 1_000_000_000_000 ? value : value * 1000;
}
