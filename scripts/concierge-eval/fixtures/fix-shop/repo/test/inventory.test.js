import assert from "node:assert/strict";
import { test } from "node:test";
import { Cart } from "../src/cart.js";
import { Inventory, OutOfStock } from "../src/inventory.js";

test("ships from its own stock", () => {
  const inventory = new Inventory();
  inventory.reserve("KETTLE", 2);
  inventory.ship("KETTLE", 2);
  assert.equal(inventory.available("KETTLE"), 0);
});

test("a new inventory starts from the default stock", () => {
  assert.equal(new Inventory().available("KETTLE"), 2);
  assert.equal(new Inventory().available("BOOK"), 3);
});

test("checkout reserves every line", () => {
  const inventory = new Inventory();
  new Cart().add("MUG", 2).add("BOOK").checkout(inventory);
  assert.equal(inventory.available("MUG"), 4);
  assert.equal(inventory.available("BOOK"), 2);
});

test("checkout reserves nothing when a line is out of stock", () => {
  const inventory = new Inventory();
  const cart = new Cart().add("MUG", 2).add("TEA-BLACK", 3).add("KETTLE", 3);
  assert.throws(() => cart.checkout(inventory), OutOfStock);
  assert.equal(inventory.available("MUG"), 6);
  assert.equal(inventory.available("TEA-BLACK"), 25);
  assert.equal(inventory.available("KETTLE"), 2);
});
