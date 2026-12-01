import { roundHalfUp } from "./money.js";

/** Tax rates by category, in percent. */
export const RATES = { food: 7, goods: 19, books: 7 };

/** Tax on one line's amount after discounts, rounded half up to the cent. */
export function lineTax(amountCents, category) {
  const rate = RATES[category];
  if (rate === undefined) throw new Error(`No tax rate for ${category}`);
  return roundHalfUp((amountCents * rate) / 100);
}
