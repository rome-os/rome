import { afterEach, describe, expect, it } from "@rstest/core";
import {
  normalizeShopifyShopDomain,
  getEnabledOAuthProviders,
  OAUTH_PROVIDERS,
  OAUTH_PROVIDER_DESCRIPTORS,
  ROME_CLOUD_REFRESHABLE_PROVIDERS,
  showGithubAppOAuth,
  showGoogleOAuth,
  showMicrosoftOAuth,
  showNotionOAuth,
  isOAuthProvider,
  isEnabledOAuthProvider,
} from "./oauth-providers.js";

describe("oauth-providers", () => {
  const original = {
    SHOW_GOOGLE_OAUTH: process.env.SHOW_GOOGLE_OAUTH,
    SHOW_MICROSOFT_OAUTH: process.env.SHOW_MICROSOFT_OAUTH,
    SHOW_GITHUB_APP_OAUTH: process.env.SHOW_GITHUB_APP_OAUTH,
    SHOW_NOTION_OAUTH: process.env.SHOW_NOTION_OAUTH,
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("exposes descriptors for every listed provider", () => {
    for (const id of OAUTH_PROVIDERS) {
      expect(OAUTH_PROVIDER_DESCRIPTORS[id].id).toBe(id);
      expect(OAUTH_PROVIDER_DESCRIPTORS[id].label).toBeTruthy();
      expect(OAUTH_PROVIDER_DESCRIPTORS[id].description).toBeTruthy();
    }
  });

  it("isOAuthProvider accepts known ids and rejects others", () => {
    expect(isOAuthProvider("google")).toBe(true);
    expect(isOAuthProvider("github")).toBe(true);
    expect(isOAuthProvider("facebook")).toBe(false);
    expect(isOAuthProvider("")).toBe(false);
  });

  it("disables Google OAuth by default", () => {
    delete process.env.SHOW_GOOGLE_OAUTH;
    delete process.env.SHOW_MICROSOFT_OAUTH;
    delete process.env.SHOW_GITHUB_APP_OAUTH;
    delete process.env.SHOW_NOTION_OAUTH;

    expect(showGoogleOAuth()).toBe(false);
    expect(getEnabledOAuthProviders()).toEqual(["github", "github_app", "shopify"]);
    expect(isEnabledOAuthProvider("google")).toBe(false);
    expect(isEnabledOAuthProvider("github")).toBe(true);
  });

  it("enables Google OAuth only when the flag is truthy", () => {
    process.env.SHOW_GOOGLE_OAUTH = "true";
    delete process.env.SHOW_MICROSOFT_OAUTH;
    delete process.env.SHOW_GITHUB_APP_OAUTH;
    delete process.env.SHOW_NOTION_OAUTH;

    expect(showGoogleOAuth()).toBe(true);
    expect(getEnabledOAuthProviders()).toEqual(["google", "github", "github_app", "shopify"]);
    expect(isEnabledOAuthProvider("google")).toBe(true);
  });

  it("offers Microsoft only when its flag is truthy, keeping existing grants loadable", () => {
    delete process.env.SHOW_MICROSOFT_OAUTH;
    expect(showMicrosoftOAuth()).toBe(false);
    expect(isEnabledOAuthProvider("microsoft")).toBe(false);
    expect(OAUTH_PROVIDERS).toContain("microsoft");
    process.env.SHOW_MICROSOFT_OAUTH = "1";
    expect(isEnabledOAuthProvider("microsoft")).toBe(true);
  });

  it("offers GitHub by repository unless its flag turns it off, and renews it through Rome Cloud", () => {
    delete process.env.SHOW_GITHUB_APP_OAUTH;
    expect(showGithubAppOAuth()).toBe(true);
    expect(isEnabledOAuthProvider("github_app")).toBe(true);
    process.env.SHOW_GITHUB_APP_OAUTH = "false";
    expect(isEnabledOAuthProvider("github_app")).toBe(false);
    expect(OAUTH_PROVIDERS).toContain("github_app");
    expect(isEnabledOAuthProvider("github")).toBe(true);
    // Its user access token lasts 8 hours; the OAuth app's never expires.
    expect(ROME_CLOUD_REFRESHABLE_PROVIDERS.has("github_app")).toBe(true);
    expect(ROME_CLOUD_REFRESHABLE_PROVIDERS.has("github")).toBe(false);
  });

  it("offers Notion only when its flag is truthy, keeping existing grants loadable", () => {
    delete process.env.SHOW_NOTION_OAUTH;
    expect(showNotionOAuth()).toBe(false);
    expect(isEnabledOAuthProvider("notion")).toBe(false);
    expect(OAUTH_PROVIDERS).toContain("notion");
    process.env.SHOW_NOTION_OAUTH = "true";
    expect(isEnabledOAuthProvider("notion")).toBe(true);
  });

  it("normalizes a Shopify store from a handle, its domain, or its admin URL", () => {
    expect(normalizeShopifyShopDomain("acme")).toBe("acme.myshopify.com");
    expect(normalizeShopifyShopDomain("https://Acme.myshopify.com/")).toBe("acme.myshopify.com");
    expect(normalizeShopifyShopDomain("https://admin.shopify.com/store/acme")).toBe(
      "acme.myshopify.com",
    );
    expect(normalizeShopifyShopDomain("admin.shopify.com/store/acme-2/products?x=1")).toBe(
      "acme-2.myshopify.com",
    );
    expect(normalizeShopifyShopDomain("acme.com")).toBeNull();
    expect(normalizeShopifyShopDomain("admin.shopify.com/store/")).toBeNull();
    expect(normalizeShopifyShopDomain("evil.com/store/acme")).toBeNull();
  });
});
