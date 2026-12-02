# shop-core

Pricing, discounts, tax and stock for a small online shop. Plain Node.js
(ES modules), no dependencies. Run the tests with `npm test`.

- `src/money.js`: amounts are integer cents everywhere; `toCents` parses a
  price such as `"19.99"`, `formatCents` prints one.
- `src/catalog.js`: the products, with their price and tax category.
- `src/discounts.js`: percent-off and buy-X-get-Y promotions on lines, and
  coupons on the whole order. A coupon's minimum spend is checked against the
  subtotal before any discount.
- `src/tax.js`: tax per line, on the line's amount after discounts, rounded
  half up to the cent.
- `src/inventory.js`: stock levels and reservations.
- `src/cart.js`: a cart's lines, totals, and checkout. Checkout reserves stock
  for every line or for none.
