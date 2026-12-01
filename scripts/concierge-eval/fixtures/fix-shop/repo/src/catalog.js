import { toCents } from "./money.js";

const PRODUCTS = [
  { sku: "TEA-GREEN", name: "Green tea, 100 g", price: "4.35", category: "food" },
  { sku: "TEA-BLACK", name: "Black tea, 100 g", price: "3.90", category: "food" },
  { sku: "MUG", name: "Stoneware mug", price: "12.95", category: "goods" },
  { sku: "KETTLE", name: "Gooseneck kettle", price: "49.99", category: "goods" },
  { sku: "FILTER", name: "Paper filters, 100", price: "2.29", category: "goods" },
  { sku: "BOOK", name: "The Tea Book", price: "19.99", category: "books" },
];

const BY_SKU = new Map(PRODUCTS.map((p) => [p.sku, { ...p, priceCents: toCents(p.price) }]));

export function getProduct(sku) {
  const product = BY_SKU.get(sku);
  if (!product) throw new Error(`Unknown product: ${sku}`);
  return product;
}

export function allProducts() {
  return [...BY_SKU.values()];
}
