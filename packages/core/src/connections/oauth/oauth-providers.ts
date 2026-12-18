import type { FinishesOn } from "@rome/api-types/connection-kinds";
import type { ConnectionIntro, ConnectionSuggestion } from "@rome/api-types/connection-suggestions";
import { GITHUB_APP_INTRO, GITHUB_INTRO } from "../github/intro.js";
import { GMAIL_INTRO, GMAIL_SUGGESTION } from "../gmail/suggestion.js";
import { OUTLOOK_INTRO, OUTLOOK_SUGGESTION } from "../outlook/suggestion.js";

export const OAUTH_PROVIDERS = [
  "google",
  "github",
  "github_app",
  "shopify",
  "microsoft",
  "notion",
] as const;

export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export interface OAuthProviderDescriptor {
  id: OAuthProvider;
  label: string;
  description: string;
  /** What the connection suggests turning on once connected. Vocabulary:
   *  docs/design/connections.md#suggestion. */
  suggestion?: ConnectionSuggestion;
  /** What the guardian can say once it is connected. */
  intro?: ConnectionIntro;
  /** Where connecting it is finished when not every client can
   *  (`ConnectionDescriptor.finishesOn`). */
  finishesOn?: FinishesOn;
}

export const OAUTH_PROVIDER_DESCRIPTORS: Record<OAuthProvider, OAuthProviderDescriptor> = {
  google: {
    id: "google",
    // Named for what it connects: Gmail, through Rome's Google app.
    label: "Gmail",
    description:
      "Find and read your mail, send mail and replies you approve, and tell you when important mail arrives.",
    suggestion: GMAIL_SUGGESTION,
    intro: GMAIL_INTRO,
  },
  github: {
    id: "github",
    label: "GitHub",
    description: "Repositories, pull requests, issues, and GitHub identity.",
    intro: GITHUB_INTRO,
  },
  github_app: {
    id: "github_app",
    label: "GitHub (by repository)",
    description:
      "Only the repositories where you install Rome's GitHub App, with access that expires every 8 hours and renews by itself.",
    intro: GITHUB_APP_INTRO,
  },
  shopify: {
    id: "shopify",
    label: "Shopify",
    description: "Products, inventory, and orders in your Shopify store.",
    // Shopify's install comes back to the dashboard's own signed-in page,
    // in a new browser tab, which a phone's app opens signed out.
    finishesOn: "computer",
  },
  microsoft: {
    id: "microsoft",
    // Named for what it connects: Outlook mail, through Rome's Microsoft app.
    label: "Outlook",
    description:
      "Find and read your mail, send new mail you approve, and tell you when important mail arrives.",
    suggestion: OUTLOOK_SUGGESTION,
    intro: OUTLOOK_INTRO,
  },
  notion: {
    id: "notion",
    label: "Notion",
    description: "Read and edit the Notion pages you share. Trash and comments need your approval.",
  },
};

/**
 * The client id of Rome OS, the public Shopify app Rome Cloud brokers stores through.
 * Its App URL is production Rome Cloud, so an instance whose `PANTHEON_BASE_ORIGIN`
 * points elsewhere still installs through production, and replacing the app needs
 * a Rome release.
 */
export const SHOPIFY_ROME_OS_CLIENT_ID = "c7248430857716e104a01db512ed40ed";

/**
 * Shopify's install link for Rome OS. Shopify asks the merchant which store and
 * for their approval, then opens Rome OS's App URL on Rome Cloud, which brokers
 * the grant back to the merchant's Rome. Connect and reconnect both use it, so
 * Rome never asks the merchant to type their store.
 */
export const SHOPIFY_INSTALL_URL = `https://admin.shopify.com/oauth/install?client_id=${SHOPIFY_ROME_OS_CLIENT_ID}`;

// A store's permanent `.myshopify.com` domain, per Shopify's own validation.
const SHOPIFY_SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** The Shopify admin URL of a store, `admin.shopify.com/store/<handle>[/...]`. */
const SHOPIFY_ADMIN_STORE_URL = /^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)(?:[/?#].*)?$/;

/**
 * Normalize what a guardian typed for their Shopify store to its
 * `<store>.myshopify.com` domain, or `null` when it isn't one. Accepts the bare
 * store handle (`acme`), the domain with an optional scheme and trailing slash,
 * or the store's admin URL (`https://admin.shopify.com/store/acme`), which is
 * the address a merchant has open.
 */
export function normalizeShopifyShopDomain(value: string | null | undefined): string | null {
  const trimmed = value
    ?.trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (!trimmed) return null;
  const adminHandle = SHOPIFY_ADMIN_STORE_URL.exec(trimmed)?.[1];
  if (adminHandle) return `${adminHandle}.myshopify.com`;
  const domain = trimmed.includes(".") ? trimmed : `${trimmed}.myshopify.com`;
  return SHOPIFY_SHOP_DOMAIN.test(domain) ? domain : null;
}

/** Providers whose expiring grants Rome Cloud can refresh. Any other provider's
 *  expiring grant answers "needs-fix" without a round trip, and degrades at
 *  expiry until the guardian reconnects. */
export const ROME_CLOUD_REFRESHABLE_PROVIDERS: ReadonlySet<OAuthProvider> = new Set([
  "google",
  "github_app",
  "shopify",
  "microsoft",
  "notion",
]);

/**
 * The two GitHub connections, Rome's OAuth app (`github`, the whole account) and
 * Rome's GitHub App (`github_app`, by repository). Both give `gh`, `git` and the
 * connector the same token file, so only one may be connected at a time.
 */
export const GITHUB_PROVIDERS: ReadonlySet<OAuthProvider> = new Set(["github", "github_app"]);

/**
 * The GitHub connection a request to connect GitHub starts, as Settings shows
 * it: Rome's GitHub App when it is offered, unless Rome's OAuth app is already
 * connected (working or broken), which keeps its own connection.
 */
export function githubConnectKind(input: {
  oauthConnected: boolean;
  appOffered: boolean;
}): "github" | "github_app" {
  return input.appOffered && !input.oauthConnected ? "github_app" : "github";
}

/** The name a connect card shows for `kind`. Settings shows GitHub's two
 *  connections as one "GitHub" card, so a card for either is GitHub too. */
export function connectCardLabel(kind: OAuthProvider): string {
  return OAUTH_PROVIDER_DESCRIPTORS[GITHUB_PROVIDERS.has(kind) ? "github" : kind].label;
}

export function isOAuthProvider(value: string): value is OAuthProvider {
  return OAUTH_PROVIDERS.includes(value as OAuthProvider);
}

function envFlagEnabled(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

export function showGoogleOAuth(): boolean {
  return envFlagEnabled(process.env.SHOW_GOOGLE_OAUTH);
}

/** Whether the Outlook connection is offered: hosted Romes turn it on. */
export function showMicrosoftOAuth(): boolean {
  return envFlagEnabled(process.env.SHOW_MICROSOFT_OAUTH);
}

/** Offered unless turned off, for a Rome Cloud that has no GitHub App set up:
 *  Rome can't tell from here, and a Connect there could only fail. */
export function showGithubAppOAuth(): boolean {
  const value = process.env.SHOW_GITHUB_APP_OAUTH?.trim().toLowerCase() ?? "";
  return !["0", "false", "no", "off"].includes(value);
}

/** Opt-in until a real Notion consent, read, edit and approved write have been verified. */
export function showNotionOAuth(): boolean {
  return envFlagEnabled(process.env.SHOW_NOTION_OAUTH);
}

export function getEnabledOAuthProviders(): OAuthProvider[] {
  return OAUTH_PROVIDERS.filter(
    (provider) =>
      (provider !== "google" || showGoogleOAuth()) &&
      (provider !== "microsoft" || showMicrosoftOAuth()) &&
      (provider !== "github_app" || showGithubAppOAuth()) &&
      (provider !== "notion" || showNotionOAuth()),
  );
}

export function isEnabledOAuthProvider(value: string): value is OAuthProvider {
  return isOAuthProvider(value) && getEnabledOAuthProviders().includes(value);
}
