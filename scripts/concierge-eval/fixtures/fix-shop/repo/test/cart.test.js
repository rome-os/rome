import assert from "node:assert/strict";
import { test } from "node:test";
import { Cart } from "../src/cart.js";

test("totals a plain cart, with tax per category", () => {
  const t = new Cart().add("BOOK").add("TEA-GREEN", 2).totals();
  // 19.99 + 2 × 4.35 = 28.69; tax 7% on both lines: 1.40 + 0.61.
  assert.equal(t.subtotal, 2869);
  assert.equal(t.discount, 0);
  assert.equal(t.tax, 201);
  assert.equal(t.total, 3070);
});

test("buy 2 get 1 makes every third mug free", () => {
  const promotions = [{ type: "bxgy", sku: "MUG", buy: 2, get: 1 }];
  assert.equal(new Cart({ promotions }).add("MUG", 3).totals().discount, 1295);
  assert.equal(new Cart({ promotions }).add("MUG", 5).totals().discount, 1295);
  assert.equal(new Cart({ promotions }).add("MUG", 6).totals().discount, 2590);
});

test("a percent promotion takes the better of two offers", () => {
  const promotions = [
    { type: "percent", sku: "KETTLE", percent: 10 },
    { type: "percent", sku: "KETTLE", percent: 15 },
  ];
  const t = new Cart({ promotions }).add("KETTLE").totals();
  assert.equal(t.discount, 750);
  assert.equal(t.tax, 807);
  assert.equal(t.total, 4999 - 750 + 807);
});

test("a coupon's minimum spend counts the subtotal before promotions", () => {
  const promotions = [{ type: "bxgy", sku: "MUG", buy: 2, get: 1 }];
  const coupon = { code: "TEN", type: "amount", cents: 1000, minSpendCents: 3500 };
  // 3 mugs: subtotal 38.85 meets 35.00; after the free mug 25.90 would not.
  const t = new Cart({ promotions, coupon }).add("MUG", 3).totals();
  assert.equal(t.discount, 1295 + 1000);
  assert.equal(t.total, 3885 - 2295 + 302);
});

test("a percent coupon is spread over lines before tax", () => {
  const coupon = { code: "P20", type: "percent", percent: 20, minSpendCents: 0 };
  const t = new Cart({ coupon }).add("KETTLE").add("BOOK").totals();
  // 69.98 − 20% = 55.98, the cent left over going to the first line:
  // kettle 39.98, book 16.00; tax 7.60 + 1.12.
  assert.equal(t.discount, 1400);
  assert.deepEqual(
    t.lines.map((l) => l.net),
    [3998, 1600],
  );
  assert.equal(t.tax, 760 + 112);
});
