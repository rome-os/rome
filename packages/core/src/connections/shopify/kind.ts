import { Effect } from "effect";
import { z } from "zod";
import { accountProfile, identityField, type OAuthKind, scopesField } from "../oauth/oauth-kind.js";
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

/** Shopify's grant profile: the connected store. A store has no handle of its
 *  own beyond its domain, so `login` is the `<store>.myshopify.com` domain. */
const schema = z
  .object({
    /** The store's `.myshopify.com` domain, which Shopify never changes. */
    subject: identityField,
    /** Also the `.myshopify.com` domain: the one Admin API host its token may
     *  go to, and the store's label in Settings. */
    login: identityField,
    /** The store's name. */
    displayName: identityField,
    /** The store owner's email. */
    email: identityField,
    scopes: scopesField,
  })
  .strict();

const profile = accountProfile(schema, (profile) => ({
  displayName: profile.displayName,
  /** The `.myshopify.com` domain reads as Shopify's handle. */
  handle: profile.login,
  email: profile.email,
  // Shopify has no store avatar.
  avatarUrl: undefined,
}));

export const shopifyKind: OAuthKind = {
  grant: "store",
  profile: {
    ...profile,
    read(raw, scopes) {
      const record = profile.read(raw, scopes);
      const domain = String(record.login ?? "");
      // `login` is the store's domain, the one host its token may go to. Without
      // it the connection would look fine and never be of use.
      if (!domain || normalizeShopifyShopDomain(domain) !== domain)
        throw new Error("Rome Cloud did not name the Shopify store's myshopify.com domain.");
      return record;
    },
  },
  // Rome Cloud keeps one own Shopify app for each person, so saving a second ends the first
  // store's renewal. Its form is not shown; before it is, Rome Cloud must keep one for each store.
  // Both are the store's domain, and `read` lets no record through without `login`.
  accountIdOf: ({ subject, login }) => {
    const domain = subject ?? login;
    return typeof domain === "string" ? domain : null;
  },
  asksFirst: askStore,
  serviceId: "shopify",
  listing: {
    agentSummary:
      "Reads and updates products and inventory, and reads orders. It can do nothing else in the store.",
    // Shopify's install comes back to the dashboard's own signed-in page,
    // in a new browser tab, which a phone's app opens signed out.
    finishesOn: "computer",
  },
  adapter: shopify,
  // A record without its store has no address, and the service says to reconnect.
  address: ({ login }) => (typeof login === "string" ? `https://${login}` : ""),
  oldCalls: {
    "system:call_shopify": ({ host, ...args }) => ({
      tool: "call",
      ...(typeof host === "string" ? { account: normalizeShopifyShopDomain(host) ?? host } : {}),
      args,
    }),
  },
};
