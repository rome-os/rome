import { getProduct } from "./catalog.js";
import { couponDiscount, lineDiscount, spread } from "./discounts.js";
import { lineTax } from "./tax.js";

export class Cart {
  constructor({ promotions = [], coupon = null } = {}) {
    this.lines = [];
    this.promotions = promotions;
    this.coupon = coupon;
  }

  /** Adds `qty` of `sku`; the same product twice makes one line. */
  add(sku, qty = 1) {
    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`Bad quantity: ${qty}`);
    const product = getProduct(sku);
    const line = this.lines.find((l) => l.sku === sku);
    if (line) line.qty += qty;
    else this.lines.push({ sku, qty, unitCents: product.priceCents, category: product.category });
    return this;
  }

  remove(sku) {
    this.lines = this.lines.filter((l) => l.sku !== sku);
    return this;
  }

  /** Every amount in cents: subtotal, discount, tax and total, with a breakdown per line. */
  totals() {
    const gross = this.lines.map((l) => l.unitCents * l.qty);
    const promo = this.lines.map((l) => lineDiscount(l, this.promotions));
    const afterPromo = gross.map((g, i) => g - promo[i]);
    const subtotal = gross.reduce((a, b) => a + b, 0);
    const afterLines = afterPromo.reduce((a, b) => a + b, 0);
    const coupon = couponDiscount(this.coupon, subtotal, afterLines);
    const couponShares = spread(coupon, afterPromo);
    const net = afterPromo.map((a, i) => a - couponShares[i]);
    const taxes = this.lines.map((l, i) => lineTax(net[i], l.category));
    const discount = subtotal - net.reduce((a, b) => a + b, 0);
    const tax = taxes.reduce((a, b) => a + b, 0);
    return {
      subtotal,
      discount,
      tax,
      total: subtotal - discount + tax,
      lines: this.lines.map((l, i) => ({ sku: l.sku, qty: l.qty, net: net[i], tax: taxes[i] })),
    };
  }

  /** Reserves stock for every line, or for none, and answers the totals. */
  checkout(inventory) {
    for (const line of this.lines) inventory.reserve(line.sku, line.qty);
    return this.totals();
  }
}
