export const DEFAULT_STOCK = {
  "TEA-GREEN": 40,
  "TEA-BLACK": 25,
  MUG: 6,
  KETTLE: 2,
  FILTER: 100,
  BOOK: 3,
};

export class OutOfStock extends Error {
  constructor(sku, wanted, available) {
    super(`Only ${available} of ${sku} left, ${wanted} wanted`);
    this.sku = sku;
    this.wanted = wanted;
    this.available = available;
  }
}

/** Stock levels and reservations. Each inventory keeps its own counts. */
export class Inventory {
  constructor(stock = DEFAULT_STOCK) {
    this.stock = stock;
    this.reserved = {};
  }

  available(sku) {
    return (this.stock[sku] ?? 0) - (this.reserved[sku] ?? 0);
  }

  reserve(sku, qty) {
    if (qty > this.available(sku)) throw new OutOfStock(sku, qty, this.available(sku));
    this.reserved[sku] = (this.reserved[sku] ?? 0) + qty;
  }

  release(sku, qty) {
    this.reserved[sku] = Math.max(0, (this.reserved[sku] ?? 0) - qty);
  }

  /** Ships reserved items: they leave stock and the reservation. */
  ship(sku, qty) {
    this.release(sku, qty);
    this.stock[sku] -= qty;
  }
}
