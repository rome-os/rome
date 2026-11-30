import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCents, roundHalfUp, toCents } from "../src/money.js";

test("parses prices to cents", () => {
  assert.equal(toCents("19.99"), 1999);
  assert.equal(toCents("4.35"), 435);
  assert.equal(toCents(12.95), 1295);
  assert.equal(toCents("5"), 500);
});

test("rounds half up, away from zero", () => {
  assert.equal(roundHalfUp(10.5), 11);
  assert.equal(roundHalfUp(10.49), 10);
  assert.equal(roundHalfUp(-2.5), -3);
});

test("formats cents", () => {
  assert.equal(formatCents(1999), "19.99");
  assert.equal(formatCents(5), "0.05");
  assert.equal(formatCents(-50), "-0.50");
});
