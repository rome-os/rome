// Promotions on lines, then coupons on the whole order.

/**
 * A line's discount in cents under its promotion, if any.
 * - { type: "percent", sku, percent }: percent off the line.
 * - { type: "bxgy", sku, buy, get }: for every `buy` paid items, `get` more free.
 *   With buy 2 get 1, three mugs cost two, six cost four, five cost four.
 */
export function lineDiscount(line, promotions) {
  let best = 0;
  for (const promo of promotions) {
    if (promo.sku !== line.sku) continue;
    let off = 0;
    if (promo.type === "percent") {
      off = Math.round((line.unitCents * line.qty * promo.percent) / 100);
    } else if (promo.type === "bxgy") {
      const free = Math.floor(line.qty / promo.buy) * promo.get;
      off = free * line.unitCents;
    }
    best = Math.max(best, off);
  }
  return best;
}

/**
 * The order-level coupon discount in cents. `subtotal` is before any
 * discount; `afterLines` is after the line promotions.
 * - { code, type: "amount", cents, minSpendCents }
 * - { code, type: "percent", percent, minSpendCents }
 */
export function couponDiscount(coupon, subtotal, afterLines) {
  if (!coupon) return 0;
  if (afterLines > subtotal) throw new Error("Promotions cannot raise the price");
  if (afterLines < (coupon.minSpendCents ?? 0)) return 0;
  if (coupon.type === "amount") return Math.min(coupon.cents, afterLines);
  if (coupon.type === "percent") return Math.round((afterLines * coupon.percent) / 100);
  throw new Error(`Unknown coupon type: ${coupon.type}`);
}

/**
 * Spreads an order-level discount over the lines in proportion to their
 * amounts, so tax can be computed per line. The shares add up exactly.
 */
export function spread(discount, amounts) {
  const total = amounts.reduce((a, b) => a + b, 0);
  if (total === 0 || discount === 0) return amounts.map(() => 0);
  const shares = amounts.map((a) => Math.floor((discount * a) / total));
  let left = discount - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % shares.length) {
    if (amounts[i] > 0) {
      shares[i] += 1;
      left -= 1;
    }
  }
  return shares;
}
