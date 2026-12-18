import { composioWait } from "../../shared/composio.js";

const service = { toolkit: "stripe", label: "Stripe" };
const triggers = [
  "STRIPE_CHARGE_FAILED",
  "STRIPE_INVOICE_PAYMENT_FAILED",
  "STRIPE_CHARGE_DISPUTE_CREATED",
  "STRIPE_CHARGE_DISPUTE_CLOSED",
  "STRIPE_CHARGE_REFUNDED",
  "STRIPE_CUSTOMER_SUBSCRIPTION_DELETED",
  "STRIPE_PAYOUT_FAILED",
  "STRIPE_CHARGE_SUCCEEDED",
].map((slug) => ({ toolkit: service.toolkit, slug, config: {} }));

export const stripeAdapter = composioWait(service, triggers).adapter;
