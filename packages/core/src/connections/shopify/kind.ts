import { Effect } from "effect";
import { accountOf, type OAuthKind, type SignedIn } from "../oauth/oauth-kind.js";
import { normalizeShopifyShopDomain } from "../oauth/oauth-providers.js";
import { askUntil } from "../setup/ask-until.js";
import type { SetupInteraction } from "../setup/types.js";
import { shopify } from "./api.js";

/** The form that asks which store to connect, for a guardian's own Shopify app. */
const SHOPIFY_STORE_FORM = {
  instructions:
    "Enter the store your own Shopify app connects to, like acme.myshopify.com, or paste the store's admin address.",
  // Says what to type, so a dialog that leaves out guidance still shows it.
  instructionsNeeded: true,
  fields: [{ name: "shop", label: "Store address", secret: false }],
  note: "Only for a Shopify app you saved in Rome Cloud. To connect Rome OS, use Connect in Shopify instead.",
} as const;

/**
 * Ask the guardian which Shopify store to connect, re-asking until the answer is
 * a `.myshopify.com` store. Shopify authorizes per store, so Rome Cloud needs the
 * store before it can send the guardian to Shopify's consent screen.
 *
 * Only a guardian's own Shopify app needs this. Rome OS connects through
 * `SHOPIFY_INSTALL_URL`, where Shopify asks which store, because Shopify's App
 * Store rules forbid a public app from asking the merchant to type it. An own
 * app has no install link Rome knows, and Rome Cloud picks the own app only when
 * the guardian saved one there, which this instance cannot see.
 */
function askStore(interact: SetupInteraction): Effect.Effect<{ shop: string }> {
  const form = { ...SHOPIFY_STORE_FORM, fields: [...SHOPIFY_STORE_FORM.fields] };
  return askUntil(interact, form, ({ shop }) => {
    const domain = normalizeShopifyShopDomain(shop);
    return domain
      ? Effect.succeed({ shop: domain })
      : Effect.fail(
          new Error(
            "Enter a store address like acme.myshopify.com, or paste your admin address like admin.shopify.com/store/acme.",
          ),
        );
  });
}

/** The store. `login` is its `<store>.myshopify.com` domain, which Shopify never
 *  changes: the id, the handle, and the one host its token may go to. Without it the
 *  connection would look fine and never be of use. */
function storeOf({ credential, person }: SignedIn) {
  const { login = "" } = person;
  if (!login || normalizeShopifyShopDomain(login) !== login)
    return Effect.fail(
      new Error("Rome Cloud did not name the Shopify store's myshopify.com domain."),
    );
  const account = accountOf({ ...person, subject: person.subject ?? login }, "Shopify");
  return Effect.succeed({ credential, account });
}

export const shopifyKind: OAuthKind = {
  accessOf: storeOf,
  // Rome Cloud keeps one own Shopify app for each person, so saving a second ends the first
  // store's renewal. Its form is not shown; before it is, Rome Cloud must keep one for each store.
  asksFirst: askStore,
  serviceId: "shopify",
  agentSummary:
    "Reads and updates products and inventory, and reads orders. It can do nothing else in the store.",
  adapter: shopify,
  // An account without its store has no address, and the service says to reconnect.
  address: (account) => (account?.handle ? `https://${account.handle}` : ""),
};
