import { describe, expect, it } from "@rstest/core";
import {
  CATALOG,
  CATALOG_BY_SLUG,
  romeManagedConnectionWorking,
  isRomeSettingsLink,
  titleCase,
} from "./connections.js";

describe("catalog", () => {
  it("omits providers without Composio-managed auth from the catalog", () => {
    expect(CATALOG_BY_SLUG.has("twitter")).toBe(false);
  });
});

describe("Rome-managed providers", () => {
  it("marks Gmail, GitHub, Slack, Notion, Shopify and Outlook as Rome-managed (brokered by Rome's integration, not Composio)", () => {
    expect(CATALOG_BY_SLUG.get("gmail")).toMatchObject({ name: "Gmail", romeManaged: true });
    expect(CATALOG_BY_SLUG.get("github")).toMatchObject({ name: "GitHub", romeManaged: true });
    expect(CATALOG_BY_SLUG.get("outlook")).toMatchObject({ name: "Outlook", romeManaged: true });
    expect(CATALOG_BY_SLUG.get("slack")).toMatchObject({ name: "Slack", romeManaged: true });
    expect(CATALOG_BY_SLUG.get("notion")).toMatchObject({ name: "Notion", romeManaged: true });
    expect(CATALOG_BY_SLUG.get("shopify")).toMatchObject({ name: "Shopify", romeManaged: true });
  });

  it("treats every other catalog provider as a normal Composio connect", () => {
    const managed = CATALOG.filter((e) => e.romeManaged).map((e) => e.slug);
    expect(managed).toEqual(["gmail", "outlook", "github", "slack", "notion", "shopify"]);
  });
});

describe("romeManagedConnectionWorking", () => {
  it("counts only a working connection as connected", () => {
    expect(romeManagedConnectionWorking({ state: "working" })).toBe(true);
    // A broken connection is on file but its token is dead: the card keeps
    // offering the reconnect.
    expect(romeManagedConnectionWorking({ state: "broken" })).toBe(false);
    expect(romeManagedConnectionWorking({ state: null })).toBe(false);
    expect(romeManagedConnectionWorking(undefined)).toBe(false);
  });

  it("reads the grants of a host from before connection states", () => {
    expect(romeManagedConnectionWorking({ grants: { store: "authorized" } })).toBe(true);
    expect(romeManagedConnectionWorking({ grants: { store: "degraded" } })).toBe(false);
    expect(romeManagedConnectionWorking({ grants: { store: "unauthorized" } })).toBe(false);
  });

  it("trusts the state over the grants when a host sends both", () => {
    expect(romeManagedConnectionWorking({ state: "broken", grants: { store: "authorized" } })).toBe(
      false,
    );
  });
});

describe("titleCase", () => {
  it("names a toolkit outside the catalog from its slug", () => {
    expect(titleCase("microsoft_teams")).toBe("Microsoft Teams");
  });
});

describe("isRomeSettingsLink", () => {
  it("tells a dashboard Settings page from an OAuth start", () => {
    expect(isRomeSettingsLink("/settings/connections/shopify")).toBe(true);
    expect(isRomeSettingsLink("/api/oauth/github/start")).toBe(false);
    expect(isRomeSettingsLink("https://broker.example/authorize")).toBe(false);
  });
});
