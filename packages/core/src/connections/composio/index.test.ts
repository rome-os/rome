import { describe, expect, it } from "@rstest/core";
import {
  COMPOSIO_SERVICES,
  type ComposioApi,
  ComposioConnections,
  type ComposioProject,
  ComposioUnavailableError,
  composioServiceOf,
  CHOOSE_COMPOSIO_PROJECT,
  readComposioProject,
  SIGN_IN_TO_COMPOSIO,
} from "./index.js";
import { type AccountRow, ROME_MANAGED_ALIAS, ROME_USER_ID } from "./managed-accounts.js";

/** Composio in memory, recording what Rome asked of it. */
function fakeComposio(accounts: (AccountRow & { userId?: string })[] = []) {
  const rows = accounts.map((row) => ({ userId: ROME_USER_ID, ...row }));
  const links: { userId: string; alias: string; callbackUrl: string }[] = [];
  const keys: string[] = [];
  const api: ComposioApi = {
    listAccounts: async (userId) => rows.filter((row) => row.userId === userId),
    listByToolkit: async (userId, toolkit) =>
      rows
        .filter((row) => row.userId === userId && row.toolkit.slug === toolkit)
        .map((row) => ({ id: row.id, alias: row.alias ?? null, status: row.status })),
    deleteAccount: async (id) => {
      rows.splice(
        rows.findIndex((row) => row.id === id),
        1,
      );
    },
    createLink: async (input) => {
      links.push(input);
      return { redirectUrl: "https://connect.composio.dev/link/abc" };
    },
    ensureAuthConfig: async () => "ac_1",
  };
  const projects: (ComposioProject | null)[] = [];
  const connections = (key: string | null = "ak_test", project: ComposioProject | null = null) =>
    new ComposioConnections({
      apiKey: async () => key,
      project: async () => project,
      orgId: async () => "ok_org",
      api: (apiKey, addressed) => {
        keys.push(apiKey);
        projects.push(addressed);
        return api;
      },
    });
  return { connections, rows, links, keys, projects };
}

const managed = (id: string, toolkit: string, status = "ACTIVE") => ({
  id,
  toolkit: { slug: toolkit },
  status,
  alias: ROME_MANAGED_ALIAS,
});

const linear = composioServiceOf("composio:linear")!;

describe("COMPOSIO_SERVICES", () => {
  it("offers no service Rome connects itself", () => {
    const offered = COMPOSIO_SERVICES.filter((s) => s.offered).map((s) => s.toolkit);
    for (const own of [
      "github",
      "slack",
      "shopify",
      "gmail",
      "outlook",
      "discord",
      "linkedin",
      "notion",
    ]) {
      expect(offered).not.toContain(own);
    }
    expect(offered).toContain("linear");
  });

  it("names Google Calendar apart from the phone's Calendar, with the Connector's mark", () => {
    expect(COMPOSIO_SERVICES.find((s) => s.toolkit === "googlecalendar")).toEqual({
      toolkit: "googlecalendar",
      name: "Google Calendar",
      glyph: "calendar",
      offered: true,
    });
  });

  it("knows a service by its id, offered or not", () => {
    expect(composioServiceOf("composio:linear")?.name).toBe("Linear");
    expect(composioServiceOf("composio:gmail")?.offered).toBe(false);
    expect(composioServiceOf("composio:nothing")).toBeNull();
    expect(composioServiceOf("linear")).toBeNull();
  });
});

describe("ComposioConnections", () => {
  it("reads nothing from Composio while signed out", async () => {
    const { connections, keys } = fakeComposio();
    expect(await connections(null).accounts()).toEqual({
      ready: false,
      reason: SIGN_IN_TO_COMPOSIO,
    });
    expect(keys).toEqual([]);
  });

  it("reaches no account with a pin made in another Composio organization", async () => {
    const { connections, keys } = fakeComposio();
    const elsewhere = { orgId: "ok_old_account", projectId: "pr_kept" };
    expect(await connections("uak_test", elsewhere).accounts()).toEqual({
      ready: false,
      reason: CHOOSE_COMPOSIO_PROJECT,
    });
    expect(keys).toEqual([]);
  });

  it("lists Rome's accounts, under the Connector's user and alias, a leftover one too", async () => {
    const { connections } = fakeComposio([
      managed("ca_1", "linear"),
      managed("ca_2", "gmail"),
      { id: "ca_3", toolkit: { slug: "linear" }, status: "ACTIVE", alias: "work" },
      { ...managed("ca_4", "linear"), userId: "someone-else" },
    ]);
    expect(await connections().accounts()).toEqual({
      ready: true,
      accounts: [
        { id: "ca_1", toolkit: "linear", status: "ACTIVE" },
        { id: "ca_2", toolkit: "gmail", status: "ACTIVE" },
      ],
    });
  });

  it("starts connecting with a link back to Rome, under the Connector's user and alias", async () => {
    const { connections, links } = fakeComposio();
    const outcome = await connections().start(linear, "https://rome.example/return");
    expect(outcome).toEqual({ kind: "redirect", url: "https://connect.composio.dev/link/abc" });
    expect(links).toEqual([
      {
        userId: ROME_USER_ID,
        authConfigId: "ac_1",
        alias: ROME_MANAGED_ALIAS,
        callbackUrl: "https://rome.example/return",
      },
    ]);
  });

  it("disconnects Rome's account and refuses while signed out", async () => {
    const { connections, rows } = fakeComposio([managed("ca_1", "linear")]);
    expect(await connections().disconnect(linear)).toEqual({ deleted: 1 });
    expect(rows).toEqual([]);
    await expect(connections(null).disconnect(linear)).rejects.toThrow(ComposioUnavailableError);
  });

  it("connects no service Rome connects itself", async () => {
    const { connections, links } = fakeComposio();
    const gmail = composioServiceOf("composio:gmail")!;
    await expect(connections().start(gmail, "https://rome.example/return")).rejects.toThrow();
    expect(links).toEqual([]);
  });
});

describe("the Composio project", () => {
  it("reaches no account with a personal key and no project pinned", async () => {
    const { connections, keys } = fakeComposio([managed("ca_1", "linear")]);
    expect(await connections("uak_test", null).accounts()).toEqual({
      ready: false,
      reason: CHOOSE_COMPOSIO_PROJECT,
    });
    await expect(connections("uak_test", null).disconnect(linear)).rejects.toThrow(
      CHOOSE_COMPOSIO_PROJECT,
    );
    expect(keys).toEqual([]);
  });

  it("addresses the project the Connector pinned", async () => {
    const { connections, projects } = fakeComposio();
    const pinned = { orgId: "ok_org", projectId: "pr_pinned" };
    await connections("uak_test", pinned).accounts();
    expect(projects).toEqual([pinned]);
  });

  it("reads the pin from Rome's settings, and none from a value that is not one", async () => {
    const settings = (value: unknown) => ({ get: async () => value });
    await expect(
      readComposioProject(settings({ orgId: "ok_org", projectId: "pr_1", projectName: "One" })),
    ).resolves.toEqual({ orgId: "ok_org", projectId: "pr_1" });
    await expect(readComposioProject(settings(null))).resolves.toBeNull();
    await expect(readComposioProject(settings({ projectId: "pr_1" }))).resolves.toBeNull();
  });
});
