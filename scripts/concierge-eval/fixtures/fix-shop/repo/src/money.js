// Amounts are integer cents everywhere, so sums never drift.

/** Cents in a price such as "19.99", 19.99 or "5". */
export function toCents(price) {
  const value = typeof price === "number" ? price : Number(String(price).trim());
  if (!Number.isFinite(value)) throw new Error(`Not a price: ${price}`);
  return Math.floor(value * 100);
}

/** Rounds a fractional number of cents half up, away from zero. */
export function roundHalfUp(cents) {
  return Math.sign(cents) * Math.round(Math.abs(cents));
}

/** "19.99" for 1999, "-0.50" for -50. */
export function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
