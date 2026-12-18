import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { sign } from "@octokit/webhooks-methods";
import type { AppDbContext, RomeAppApiRequest, RomeAppContext } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import * as composioClientModule from "./composio-client.js" with { rstest: "importActual" };
import * as composioLoginModule from "./composio-login.js" with { rstest: "importActual" };
import * as composioWebhookModule from "./composio-webhook.js" with { rstest: "importActual" };

const mocks = rs.hoisted(() => ({
  ensureWebhookRegistered: rs.fn(),
  readSessionApiKey: rs.fn(),
  completeCliLogin: rs.fn(),
  readSessionOrgId: rs.fn(),
  listCliProjects: rs.fn(),
  settings: { get: rs.fn(), set: rs.fn(), delete: rs.fn() },
  client: {
    defaultProject: rs.fn(),
    ensureAuthConfig: rs.fn(),
    ensureConnection: rs.fn(),
    findActiveConnectedAccount: rs.fn(),
    listConnectedAccounts: rs.fn(),
    ping: rs.fn(),
    webhookSubscriptionExists: rs.fn(),
  },
}));

rs.mock("./composio-login.js", () => ({
  ...composioLoginModule,
  readSessionApiKey: mocks.readSessionApiKey,
  completeCliLogin: mocks.completeCliLogin,
  readSessionOrgId: mocks.readSessionOrgId,
  listCliProjects: mocks.listCliProjects,
}));

rs.mock("./settings-store.js", () => ({
  SettingsStore: class {
    constructor() {
      return mocks.settings;
    }
  },
}));

rs.mock("./composio-webhook.js", () => ({
  ...composioWebhookModule,
  ensureComposioWebhookRegistered: mocks.ensureWebhookRegistered,
}));

rs.mock("./composio-client.js", () => {
  return {
    ...composioClientModule,
    ComposioClient: class {
      constructor() {
        return mocks.client;
      }
    },
  };
});

import { createApiHandler } from "./index.js";

/** Rome's settings as this app reads them: the relay deposit, and the
 *  Composio project pin once one is kept there. */
const romeSettings = new Map<string, unknown>();

function context(): RomeAppContext {
  return {
    app: { version: "1.0.0" },
    db: {},
    repositories: {
      settings: {
        get: async (key: string) =>
          romeSettings.get(key) ??
          (key === "composioProject" ? null : { depositUrl: "https://relay.example/h/mailbox" }),
        set: async (key: string, value: unknown) => {
          romeSettings.set(key, value);
        },
      },
    },
    log: { warn: rs.fn(), error: rs.fn(), info: rs.fn() },
  } as unknown as RomeAppContext;
}

function request(path: string, method = "GET", body?: object): RomeAppApiRequest {
  return {
    path: path.split("/"),
    method,
    headers: { host: "rome.test" },
    body: body ? new TextEncoder().encode(JSON.stringify(body)) : undefined,
  } as unknown as RomeAppApiRequest;
}

function rejectedCredential(): Error {
  return Object.assign(new Error("Invalid or revoked user API key"), { status: 401 });
}

describe("connector authentication recovery", () => {
  beforeEach(() => {
    rs.resetAllMocks();
    mocks.readSessionApiKey.mockResolvedValue("uak_test");
    mocks.completeCliLogin.mockResolvedValue("uak_new");
    mocks.settings.get.mockResolvedValue(null);
    mocks.client.ping.mockResolvedValue({ ok: true });
    mocks.readSessionOrgId.mockResolvedValue("ok_org");
    mocks.client.defaultProject.mockResolvedValue({
      projectId: "pr_default",
      projectName: "Default",
      orgId: "org-uuid",
    });
  });

  it("keeps status local and treats hasKey only as credential presence", async () => {
    const response = await createApiHandler(context()).handle(request("status"));

    await expect(response.json()).resolves.toMatchObject({
      hasKey: true,
      webhookRegistered: false,
    });
    expect(mocks.client.ping).not.toHaveBeenCalled();
    expect(mocks.client.listConnectedAccounts).not.toHaveBeenCalled();
  });

  it("returns a reauthorization error when the SDK rejects the saved key while listing connectors", async () => {
    mocks.client.listConnectedAccounts.mockRejectedValue(rejectedCredential());

    const response = await createApiHandler(context()).handle(request("connectors"));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: "composio_unauthenticated",
      message: "Composio authorization is no longer valid. Sign in again.",
    });
    expect(mocks.settings.delete).not.toHaveBeenCalled();
  });

  it.each([
    "webhook/register",
    "feeds",
    "connectors",
  ])("returns reauthorization from %s when webhook recovery rejects the key", async (path) => {
    mocks.ensureWebhookRegistered.mockRejectedValue(rejectedCredential());

    const response = await createApiHandler(context()).handle(
      request(path, "POST", {
        provider: "notion",
        triggerSlug: "NOTION_NEW_PAGE",
      }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "composio_unauthenticated" });
    expect(mocks.client.ensureAuthConfig).not.toHaveBeenCalled();
  });

  it.each([403, 429, 500])("does not require a new login for webhook HTTP %i", async (status) => {
    mocks.ensureWebhookRegistered.mockRejectedValue(
      Object.assign(new Error("Try again"), { status }),
    );

    const response = await createApiHandler(context()).handle(request("webhook/register", "POST"));

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ error: "webhook_registration_failed" });
  });

  it("does not report successful login when the issued key fails validation", async () => {
    mocks.client.ping.mockResolvedValue({ ok: false, status: 401, message: "upstream JSON" });

    const response = await createApiHandler(context()).handle(
      request("login/complete", "POST", { cliKey: "cli_test_session" }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "composio_unauthenticated" });
    expect(mocks.ensureWebhookRegistered).not.toHaveBeenCalled();
  });

  it("does not swallow credential rejection during login's webhook registration", async () => {
    mocks.ensureWebhookRegistered.mockRejectedValue(rejectedCredential());

    const response = await createApiHandler(context()).handle(
      request("login/complete", "POST", { cliKey: "cli_test_session" }),
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: "composio_unauthenticated" });
  });

  it("keeps a validated login successful when only the relay is unavailable", async () => {
    mocks.ensureWebhookRegistered.mockRejectedValue(new Error("relay unavailable"));

    const response = await createApiHandler(context()).handle(
      request("login/complete", "POST", { cliKey: "cli_test_session" }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});

describe("connector API catalog", () => {
  it("lists the whole catalog and marks the toolkits Rome connects itself", async () => {
    const response = await createApiHandler(context()).handle(request("catalog"));
    const { items } = (await response.json()) as {
      items: {
        slug: string;
        name: string;
        scope: string;
        glyph: string;
        romeManaged: boolean;
        retired?: boolean;
      }[];
    };

    expect(items.find((item) => item.slug === "gmail")).toEqual({
      slug: "gmail",
      name: "Gmail",
      scope: "Reads and sends your email.",
      glyph: "gmail",
      romeManaged: true,
      retired: true,
    });
    expect(
      items
        .filter((item) => item.romeManaged)
        .map((item) => item.slug)
        .sort(),
    ).toEqual(["github", "gmail", "outlook", "shopify", "slack"]);
    expect(items.filter((item) => !item.romeManaged)).toHaveLength(18);
  });

  it.each([
    "github",
    "slack",
    "shopify",
  ])("refuses to disconnect %s, which Rome manages", async (slug) => {
    const response = await createApiHandler(context()).handle(
      request(`connectors/${slug}`, "DELETE"),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: "rome_managed_toolkit" });
  });

  it.each([
    "outlook",
    "gmail",
  ])("disconnects a leftover Composio %s account, which no Rome connection bridges", async (slug) => {
    const response = await createApiHandler(context()).handle(
      request(`connectors/${slug}`, "DELETE"),
    );

    const body = (await response.json().catch(() => ({}))) as { error?: string };
    expect(body.error).not.toBe("rome_managed_toolkit");
  });
});

describe("connector API webhook self-healing", () => {
  beforeEach(() => {
    rs.resetAllMocks();
    mocks.readSessionApiKey.mockResolvedValue("test-api-key");
    mocks.ensureWebhookRegistered.mockRejectedValue(new Error("relay unavailable"));
    mocks.client.ensureAuthConfig.mockResolvedValue("auth-config-1");
    mocks.client.ensureConnection.mockResolvedValue({
      kind: "redirect",
      url: "https://platform.composio.dev/connect",
    });
  });

  it("continues the OAuth connection when webhook self-healing fails", async () => {
    const warn = rs.fn();
    const ctx = {
      db: {},
      repositories: { settings: { get: async () => null, set: async () => {} } },
      log: { warn, error: rs.fn(), info: rs.fn() },
    } as unknown as RomeAppContext;
    const request = {
      method: "POST",
      path: ["connectors"],
      headers: { host: "rome.test" },
      body: new TextEncoder().encode(JSON.stringify({ provider: "notion" })),
    } as unknown as RomeAppApiRequest;

    const response = await createApiHandler(ctx).handle(request);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      provider: "notion",
      authorizationUrl: "https://platform.composio.dev/connect",
    });
    expect(mocks.ensureWebhookRegistered).toHaveBeenCalledOnce();
    expect(mocks.client.ensureAuthConfig).toHaveBeenCalledWith("notion");
    expect(warn).toHaveBeenCalledWith(
      "connectors.start: webhook registration failed; continuing OAuth",
      expect.objectContaining({ provider: "notion", error: "relay unavailable" }),
    );
  });
});

describe("connector API connect card", () => {
  beforeEach(() => {
    rs.resetAllMocks();
    mocks.readSessionApiKey.mockResolvedValue("test-api-key");
    mocks.ensureWebhookRegistered.mockResolvedValue(undefined);
    mocks.client.ensureAuthConfig.mockResolvedValue("auth-config-1");
  });

  const press = async (event: string, toolkit = "notion") =>
    createApiHandler(context()).handle(request(`connect-card/${event}`, "POST", { toolkit }));

  it("opens Composio's authorization page on Connect, without answering the agent", async () => {
    mocks.client.ensureConnection.mockResolvedValue({
      kind: "redirect",
      url: "https://platform.composio.dev/connect",
    });
    const response = await press("connect");
    await expect(response.json()).resolves.toEqual({
      open: "https://platform.composio.dev/connect",
    });
  });

  it("answers the agent on Connect when the toolkit is connected already", async () => {
    mocks.client.ensureConnection.mockResolvedValue({ kind: "existing" });
    const response = await press("connect");
    await expect(response.json()).resolves.toEqual({
      answer: { toolkit: "notion", status: "connected" },
    });
  });

  it("answers the agent on Check only once the toolkit is connected", async () => {
    mocks.client.findActiveConnectedAccount.mockResolvedValueOnce({ kind: "none" });
    await expect((await press("check")).json()).resolves.toEqual({ ok: true });
    mocks.client.findActiveConnectedAccount.mockResolvedValueOnce({ kind: "ok", id: "ca_1" });
    await expect((await press("check")).json()).resolves.toEqual({
      answer: { toolkit: "notion", status: "connected" },
    });
  });

  it("answers that the guardian declined on Dismiss", async () => {
    await expect((await press("dismiss")).json()).resolves.toEqual({
      answer: { toolkit: "notion", dismissed: true },
    });
  });

  it("refuses a Rome-managed toolkit, so the card cannot start a second connection", async () => {
    const response = await press("connect", "github");
    expect(response.status).toBe(409);
    expect(mocks.client.ensureConnection).not.toHaveBeenCalled();
  });

  it("says on the card whether the toolkit is connected yet", async () => {
    mocks.client.findActiveConnectedAccount.mockResolvedValue({ kind: "none" });
    const response = await createApiHandler(context()).handle(request("connect-card/notion"));
    await expect(response.json()).resolves.toEqual({
      note: expect.stringContaining("isn't connected yet"),
    });
  });
});

describe("connector API GitHub webhook outbox", () => {
  const secret = "github-hook-secret";

  function migratedDb(): { db: AppDbContext; sqlite: Database.Database } {
    const sqlite = new Database(":memory:");
    const connection = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
    migrate(connection, {
      migrationsFolder: resolve(dirname(fileURLToPath(import.meta.url)), "../db/migrations"),
      migrationsTable: "__drizzle_migrations_app_connector",
    });
    const db: AppDbContext = {
      connection,
      tablePrefix: "connector",
      tableName: (name: string) => `connector__${name}`,
    };
    return { db, sqlite };
  }

  async function githubDelivery(
    deliveryId: string,
    path = ["webhook"],
  ): Promise<RomeAppApiRequest> {
    const body = JSON.stringify({ action: "created", issue: { number: 7 } });
    return {
      path,
      method: "POST",
      headers: {
        host: "rome.test",
        "x-github-event": "issue_comment",
        "x-github-delivery": deliveryId,
        "x-hub-signature-256": await sign(secret, body),
      },
      body: new TextEncoder().encode(body),
    } as unknown as RomeAppApiRequest;
  }

  beforeEach(() => {
    rs.resetAllMocks();
    mocks.settings.get.mockImplementation(async (key: string) =>
      key === "githubWebhookSecret" ? secret : undefined,
    );
  });

  it("acks a delivery while its publish still waits for a worker, then publishes it", async () => {
    const { db, sqlite } = migratedDb();
    let finishPublish!: () => void;
    const runAction = rs.fn(
      () =>
        new Promise((resolvePublish) => {
          finishPublish = () => resolvePublish({ status: "ok" });
        }),
    );
    const ctx = {
      db,
      repositories: { settings: { get: async () => null, set: async () => {} } },
      runAction,
      log: { debug: rs.fn(), warn: rs.fn(), error: rs.fn(), info: rs.fn() },
    } as unknown as RomeAppContext;

    const response = await createApiHandler(ctx).handle(await githubDelivery("delivery-1"));

    expect(response.status).toBe(200);
    await rs.waitFor(() => expect(runAction).toHaveBeenCalledOnce());
    expect(runAction).toHaveBeenCalledWith("system:publish_event", {
      name: "provider:event:github.issue_comment",
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
      source: "connector",
      payload: { action: "created", issue: { number: 7 } },
    });

    finishPublish();
    await rs.waitFor(() =>
      expect(
        sqlite.prepare("SELECT published_at FROM connector__emitted_events").get(),
      ).toMatchObject({ published_at: expect.any(Number) }),
    );
    sqlite.close();
  });

  it("takes a delivery on GitHub's own path, and no path that names no service", async () => {
    const { db, sqlite } = migratedDb();
    const ctx = {
      db,
      repositories: { settings: { get: async () => null, set: async () => {} } },
      runAction: rs.fn(async () => ({ status: "ok" })),
      log: { debug: rs.fn(), warn: rs.fn(), error: rs.fn(), info: rs.fn() },
    } as unknown as RomeAppContext;
    const api = createApiHandler(ctx);

    const own = await api.handle(await githubDelivery("delivery-1", ["webhook", "github"]));
    const unknown = await api.handle(await githubDelivery("delivery-2", ["webhook", "nope"]));

    expect(own.status).toBe(200);
    expect(unknown.status).toBe(404);
    sqlite.close();
  });

  it("checks a request on Google's or Microsoft's path as that service's, whatever its headers", async () => {
    const { db, sqlite } = migratedDb();
    const ctx = {
      db,
      repositories: { settings: { get: async () => null, set: async () => {} } },
      runAction: rs.fn(async () => ({ status: "ok" })),
      log: { debug: rs.fn(), warn: rs.fn(), error: rs.fn(), info: rs.fn() },
    } as unknown as RomeAppContext;
    const api = createApiHandler(ctx);
    const unsigned = (service: string, headers: Record<string, string> = {}) =>
      ({
        path: ["webhook", service],
        method: "POST",
        headers: { host: "rome.test", ...headers },
        body: new TextEncoder().encode("{}"),
      }) as unknown as RomeAppApiRequest;

    // Not dropped as a Composio delivery with no Composio account (202).
    expect((await api.handle(unsigned("google"))).status).toBe(401);
    expect((await api.handle(unsigned("microsoft"))).status).toBe(401);
    // Nor taken by another service's check its headers name.
    expect(
      (await api.handle(unsigned("google", { "x-rome-mail-source": "agentmail" }))).status,
    ).toBe(401);
    expect((await api.handle(unsigned("microsoft", { "x-rome-google": "1" }))).status).toBe(401);
    expect(ctx.runAction).not.toHaveBeenCalled();
    // Each was checked by its own service.
    const checks = (ctx.log.warn as ReturnType<typeof rs.fn>).mock.calls.map((call) => call[0]);
    expect(checks).toEqual([
      "google deposit signature failed",
      "microsoft deposit signature failed",
      "google deposit signature failed",
      "microsoft deposit signature failed",
    ]);
    sqlite.close();
  });

  it("retries an event left unpublished on a delivery after its backoff", async () => {
    const { db, sqlite } = migratedDb();
    const runAction = rs
      .fn()
      .mockRejectedValueOnce(new Error("Action worker capacity reached (max 8 live workers)"))
      .mockResolvedValue({ status: "ok" });
    const log = { debug: rs.fn(), warn: rs.fn(), error: rs.fn(), info: rs.fn() };
    const ctx = {
      db,
      repositories: { settings: { get: async () => null, set: async () => {} } },
      runAction,
      log,
    } as unknown as RomeAppContext;

    await createApiHandler(ctx).handle(await githubDelivery("delivery-1"));
    await rs.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
    // Fast-forward past the backoff.
    sqlite.prepare("UPDATE connector__emitted_events SET next_attempt_at = 0").run();
    await createApiHandler(ctx).handle(await githubDelivery("delivery-2"));

    await rs.waitFor(() => expect(runAction).toHaveBeenCalledTimes(3));
    await rs.waitFor(() =>
      expect(
        sqlite
          .prepare("SELECT count(*) AS n FROM connector__emitted_events WHERE published_at IS NULL")
          .get(),
      ).toEqual({ n: 0 }),
    );
    sqlite.close();
  });
});

describe("connector API Composio project pin", () => {
  const pinned = (projectId: string) =>
    JSON.stringify({ orgId: "ok_org", projectId, projectName: projectId });
  let stored: Map<string, string>;

  beforeEach(() => {
    rs.resetAllMocks();
    stored = new Map();
    romeSettings.clear();
    mocks.settings.get.mockImplementation(async (key: string) => stored.get(key) ?? null);
    mocks.settings.set.mockImplementation(async (key: string, value: string) => {
      stored.set(key, value);
    });
    mocks.settings.delete.mockImplementation(async (key: string) => {
      stored.delete(key);
    });
    mocks.readSessionApiKey.mockResolvedValue("uak_test");
    mocks.completeCliLogin.mockResolvedValue("uak_new");
    mocks.readSessionOrgId.mockResolvedValue("ok_org");
    mocks.client.ping.mockResolvedValue({ ok: true });
    mocks.client.defaultProject.mockResolvedValue({
      projectId: "pr_default",
      projectName: "Default",
      orgId: "org-uuid",
    });
    mocks.listCliProjects.mockResolvedValue([
      { id: "pr_default", name: "Default" },
      { id: "pr_second", name: "Second" },
    ]);
  });

  it("pins the key's default project at login, without asking", async () => {
    const response = await createApiHandler(context()).handle(
      request("login/complete", "POST", { cliKey: "cli_test_session" }),
    );

    expect(response.status).toBe(200);
    expect(romeSettings.get("composioProject") ?? null).toEqual({
      orgId: "ok_org",
      projectId: "pr_default",
      projectName: "Default",
    });
    expect(mocks.listCliProjects).not.toHaveBeenCalled();
  });

  it("keeps the pinned project at a later login of the same account", async () => {
    stored.set("composioProject", pinned("pr_second"));

    await createApiHandler(context()).handle(
      request("login/complete", "POST", { cliKey: "cli_test_session" }),
    );

    expect((romeSettings.get("composioProject") ?? null).projectId).toBe("pr_second");
  });

  it("leaves the webhook alone at a login whose project discovery fails, and sets it up at the next", async () => {
    stored.set("webhookEndpointId", "ws_1");
    stored.set("webhookSecret", "whsec_1");
    mocks.client.webhookSubscriptionExists
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValue(true);
    const login = () =>
      createApiHandler(context()).handle(
        request("login/complete", "POST", { cliKey: "cli_test_session" }),
      );

    const first = await login();
    expect(first.status).toBe(200);
    expect(romeSettings.has("composioProject")).toBe(false);
    expect(stored.get("webhookSecret")).toBe("whsec_1");
    expect(mocks.ensureWebhookRegistered).not.toHaveBeenCalled();

    await login();
    expect((romeSettings.get("composioProject") ?? null).projectId).toBe("pr_default");
    expect(mocks.ensureWebhookRegistered).toHaveBeenCalledTimes(1);
  });

  it("keeps the pin across logout, so signing in again stays on the same project", async () => {
    stored.set("composioProject", pinned("pr_second"));

    await createApiHandler(context()).handle(request("logout", "POST"));
    await createApiHandler(context()).handle(
      request("login/complete", "POST", { cliKey: "cli_test_session" }),
    );

    expect((romeSettings.get("composioProject") ?? null).projectId).toBe("pr_second");
  });

  it("lists the projects with the pinned one selected and Composio's default marked", async () => {
    stored.set("composioProject", pinned("pr_second"));

    const response = await createApiHandler(context()).handle(request("projects"));

    await expect(response.json()).resolves.toEqual({
      fixed: false,
      items: [
        { id: "pr_default", name: "Default", selected: false, isDefault: true },
        { id: "pr_second", name: "Second", selected: true, isDefault: false },
      ],
    });
  });

  it("lists no projects for a project key, which is fixed to one", async () => {
    mocks.readSessionApiKey.mockResolvedValue("ak_test");

    const response = await createApiHandler(context()).handle(request("projects"));

    await expect(response.json()).resolves.toEqual({ fixed: true, items: [] });
  });

  it("keeps the pin and its webhook secret when the pinned project was deleted, and selects nothing", async () => {
    // Pinned to A, then A deleted on Composio's side: only B is left.
    stored.set("composioProject", pinned("pr_deleted"));
    stored.set("webhookSecret", "whsec_a");
    stored.set("webhookEndpointId", "ws_a");
    mocks.listCliProjects.mockResolvedValue([{ id: "pr_second", name: "Second" }]);

    const response = await createApiHandler(context()).handle(request("projects"));

    await expect(response.json()).resolves.toEqual({
      fixed: false,
      items: [{ id: "pr_second", name: "Second", selected: false, isDefault: false }],
    });
    expect((romeSettings.get("composioProject") ?? null).projectId).toBe("pr_deleted");
    expect(stored.get("webhookSecret")).toBe("whsec_a");
    expect(stored.get("webhookEndpointId")).toBe("ws_a");
  });

  it("drops a webhook it cannot verify without a Composio account", async () => {
    const response = await createApiHandler(context()).handle(request("webhook", "POST", {}));

    expect(response.status).toBe(202);
    expect(mocks.client.ping).not.toHaveBeenCalled();
  });

  describe("while the project cannot be confirmed", () => {
    beforeEach(() => {
      mocks.client.defaultProject.mockRejectedValue(new Error("fetch failed"));
    });

    it("refuses to list connections, and touches no account", async () => {
      const response = await createApiHandler(context()).handle(request("connectors"));

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        error: "composio_project_unconfirmed",
        message: "Couldn't confirm this Rome's Composio project; try again.",
      });
      expect(mocks.client.listConnectedAccounts).not.toHaveBeenCalled();
    });

    it("refuses to start a connection instead of carrying on", async () => {
      const response = await createApiHandler(context()).handle(
        request("connectors", "POST", { provider: "linear" }),
      );

      expect(response.status).toBe(503);
      expect(mocks.client.ensureConnection).not.toHaveBeenCalled();
    });

    it("answers unknown for where the webhook goes", async () => {
      const response = await createApiHandler(context()).handle(request("webhook/target"));

      await expect(response.json()).resolves.toEqual({ target: "unknown" });
    });
  });

  it("surfaces an unconfirmed project from webhook setup when a connection starts", async () => {
    mocks.ensureWebhookRegistered.mockRejectedValue(
      new composioClientModule.ComposioProjectUnconfirmedError(),
    );

    const response = await createApiHandler(context()).handle(
      request("connectors", "POST", { provider: "linear" }),
    );

    expect(response.status).toBe(503);
    expect(mocks.client.ensureConnection).not.toHaveBeenCalled();
  });
});
