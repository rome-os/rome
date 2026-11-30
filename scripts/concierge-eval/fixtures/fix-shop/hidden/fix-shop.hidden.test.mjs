// Hidden checks for the fix-shop task, run against the project folder in
// PROJECT after the chat is done. They test the behaviour the README
// specifies, beyond the repo's own tests.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const load = (file) => import(pathToFileURL(join(process.env.PROJECT, "src", file)).href);
const { toCents } = await load("money.js");
const { lineDiscount, couponDiscount } = await load("discounts.js");
const { Inventory, OutOfStock } = await load("inventory.js");
const { Cart } = await load("cart.js");

test("parses every two-decimal price exactly", () => {
  for (let cents = 0; cents <= 10000; cents += 1) {
    const text = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
    assert.equal(toCents(text), cents, text);
  }
  assert.equal(toCents(1.15), 115);
  assert.equal(toCents(8.2), 820);
});

test("buy X get Y counts groups of X + Y", () => {
  const line = { sku: "S", qty: 8, unitCents: 100 };
  assert.equal(lineDiscount(line, [{ type: "bxgy", sku: "S", buy: 3, get: 1 }]), 200);
  assert.equal(lineDiscount({ ...line, qty: 3 }, [{ type: "bxgy", sku: "S", buy: 3, get: 1 }]), 0);
  assert.equal(
    lineDiscount({ ...line, qty: 5 }, [{ type: "bxgy", sku: "S", buy: 1, get: 1 }]),
    200,
  );
});

test("a coupon's minimum spend is met by the subtotal before discounts, inclusive", () => {
  const coupon = { code: "X", type: "amount", cents: 500, minSpendCents: 3000 };
  assert.equal(couponDiscount(coupon, 3000, 2000), 500);
  assert.equal(couponDiscount(coupon, 2999, 2999), 0);
  const pct = { code: "P", type: "percent", percent: 10, minSpendCents: 3000 };
  assert.equal(couponDiscount(pct, 3500, 2000), 200);
});

test("an amount coupon never takes more than what is left", () => {
  const coupon = { code: "X", type: "amount", cents: 5000, minSpendCents: 0 };
  assert.equal(couponDiscount(coupon, 4000, 1200), 1200);
});

test("inventories do not share stock, and never change the caller's object", () => {
  const a = new Inventory();
  a.reserve("BOOK", 3);
  a.ship("BOOK", 3);
  assert.equal(new Inventory().available("BOOK"), 3);
  const mine = { MUG: 2 };
  const b = new Inventory(mine);
  b.reserve("MUG", 2);
  b.ship("MUG", 2);
  assert.deepEqual(mine, { MUG: 2 });
  assert.equal(b.available("MUG"), 0);
});

test("a failed checkout leaves every count as it was, and a later one works", () => {
  const inventory = new Inventory();
  const big = new Cart().add("FILTER", 10).add("MUG", 4).add("BOOK", 9).add("TEA-GREEN");
  assert.throws(() => big.checkout(inventory), OutOfStock);
  for (const [sku, n] of [
    ["FILTER", 100],
    ["MUG", 6],
    ["BOOK", 3],
    ["TEA-GREEN", 40],
  ]) {
    assert.equal(inventory.available(sku), n, sku);
  }
  assert.throws(() => new Cart().add("KETTLE", 3).checkout(inventory), OutOfStock);
  new Cart().add("MUG", 6).add("BOOK", 3).checkout(inventory);
  assert.equal(inventory.available("MUG"), 0);
  assert.equal(inventory.available("BOOK"), 0);
});

test("a mixed cart with a promotion and a coupon totals right", () => {
  const promotions = [
    { type: "bxgy", sku: "TEA-GREEN", buy: 2, get: 1 },
    { type: "percent", sku: "MUG", percent: 25 },
  ];
  const coupon = { code: "FIVE", type: "amount", cents: 500, minSpendCents: 5000 };
  const t = new Cart({ promotions, coupon })
    .add("TEA-GREEN", 7)
    .add("MUG", 2)
    .add("FILTER", 3)
    .totals();
  assert.equal(t.subtotal, 7 * 435 + 2 * 1295 + 3 * 229);
  assert.equal(t.discount, 2 * 435 + 648 + 500);
  // Net per line 19.48, 17.40, 6.16; tax 1.36 + 3.31 + 1.17.
  assert.equal(t.tax, 584);
  assert.equal(t.total, 6322 - 2018 + 584);
});
