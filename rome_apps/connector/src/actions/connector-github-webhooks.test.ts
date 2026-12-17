import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import {
  resolveGithubHookUrls,
  subscribeGithubWebhook,
  unionGithubEvents,
} from "./connector-github-subscribe/index.js";
import { unsubscribeGithubWebhook } from "./connector-github-unsubscribe/index.js";
import type {
  GithubHook,
  GithubHookClient,
  GithubHookMutationInput,
} from "./github-hook-client.js";

const readGithubOAuthToken = rs.fn();
rs.mock("../api/github-proxy.js", () => ({
  readGithubOAuthToken: () => readGithubOAuthToken(),
}));

const { createAction } = await import("./connector-github-subscribe/index.js");
const { SettingsStore } = await import("../api/settings-store.js");

const config: ActionConfig = {
  name: "connector_github_subscribe",
  type: "custom",
  description: "connector_github_subscribe",
  complexity: "simple",
  speed: "moderate",
  reliability: "medium",
  sideEffects: "write",
};

const RELAY_URL = "https://relay.example/h/mbox";
const HOOK_URL = `${RELAY_URL}/apps/connector/github`;
const LEGACY_URL = "https://acme.romeos.cc/api/app-api/connector/webhook";

function hook(id: number, url: string, events: string[] = ["push"]): GithubHook {
  return { id, events, config: { url } };
}

function makeClient(initial: GithubHook[]): GithubHookClient & {
  calls: Array<{ op: string; hookId?: number; input?: GithubHookMutationInput }>;
} {
  const hooks = [...initial];
  const calls: Array<{ op: string; hookId?: number; input?: GithubHookMutationInput }> = [];
  return {
    calls,
    async listHooks() {
      calls.push({ op: "list" });
      return hooks;
    },
    async createHook(input) {
      calls.push({ op: "create", input });
      const created = hook(100 + calls.length, input.config.url, input.events);
      hooks.push(created);
      return created;
    },
    async updateHook(hookId, input) {
      calls.push({ op: "update", hookId, input });
      const existing = hooks.find((h) => h.id === hookId);
      if (!existing) throw Object.assign(new Error("missing hook"), { status: 404 });
      existing.config = input.config;
      existing.events = input.events;
      existing.active = input.active;
      return existing;
    },
    async deleteHook(hookId) {
      calls.push({ op: "delete", hookId });
      const index = hooks.findIndex((h) => h.id === hookId);
      if (index >= 0) hooks.splice(index, 1);
    },
  };
}

beforeEach(() => {
  rs.clearAllMocks();
  rs.unstubAllEnvs();
});

describe("unionGithubEvents", () => {
  it("preserves existing events and adds requested events", () => {
    expect(unionGithubEvents(["push", "issues"], ["pull_request", "push"])).toEqual([
      "push",
      "issues",
      "pull_request",
    ]);
  });

  it("preserves GitHub wildcard semantics", () => {
    expect(unionGithubEvents(["push"], ["*"])).toEqual(["*"]);
    expect(unionGithubEvents(["*"], ["issues"])).toEqual(["*"]);
  });
});

describe("subscribeGithubWebhook", () => {
  it("creates a relay hook when no Rome-owned hook exists", async () => {
    const client = makeClient([hook(1, "https://elsewhere.example/webhook")]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["push"],
      secret: "secret",
    });

    expect(result).toMatchObject({ created: true, migrated: false, events: ["push"] });
    expect(client.calls.map((c) => c.op)).toEqual(["list", "create"]);
    expect(client.calls[1].input?.config.url).toBe(HOOK_URL);
  });

  it("migrates an existing legacy direct hook to the relay URL", async () => {
    const client = makeClient([hook(7, LEGACY_URL, ["push"])]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["issues"],
      secret: "secret",
    });

    expect(result).toMatchObject({
      hookId: 7,
      created: false,
      migrated: true,
      events: ["push", "issues"],
    });
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update"]);
    expect(client.calls[1]).toMatchObject({ op: "update", hookId: 7 });
    expect(client.calls[1].input?.config.url).toBe(HOOK_URL);
  });

  it("moves a hook on the mailbox's URL with no name to the app's GitHub path", async () => {
    const client = makeClient([hook(7, RELAY_URL, ["push"])]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["issues"],
      secret: "secret",
    });

    expect(result).toMatchObject({ hookId: 7, migrated: true, events: ["push", "issues"] });
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update"]);
    expect(client.calls[1].input?.config.url).toBe(HOOK_URL);
  });

  it("leaves one hook, with both hooks' events, when the old and the new URL each have one", async () => {
    const client = makeClient([hook(1, HOOK_URL, ["push"]), hook(2, RELAY_URL, ["issues"])]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["push"],
      secret: "secret",
    });

    expect(result).toMatchObject({ hookId: 1, deletedDuplicates: 1, events: ["push", "issues"] });
    const left = await client.listHooks();
    expect(left.map((h) => [h.id, h.config?.url, h.events])).toEqual([
      [1, HOOK_URL, ["push", "issues"]],
    ]);
  });

  it("does not take the events of an old hook that was turned off", async () => {
    const client = makeClient([
      hook(1, HOOK_URL, ["push"]),
      { ...hook(2, RELAY_URL, ["*"]), active: false },
    ]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["push"],
      secret: "secret",
    });

    expect(result).toMatchObject({ hookId: 1, deletedDuplicates: 1, events: ["push"] });
    const left = await client.listHooks();
    expect(left.map((h) => [h.id, h.config?.url, h.events])).toEqual([[1, HOOK_URL, ["push"]]]);
  });

  it("keeps the events of every duplicate hook on the app's GitHub path", async () => {
    const client = makeClient([hook(1, HOOK_URL, ["push"]), hook(2, HOOK_URL, ["issues"])]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["pull_request"],
      secret: "secret",
    });

    expect(result).toMatchObject({
      hookId: 1,
      migrated: false,
      deletedDuplicates: 1,
      events: ["push", "issues", "pull_request"],
    });
    const left = await client.listHooks();
    expect(left.map((h) => [h.id, h.config?.url, h.events])).toEqual([
      [1, HOOK_URL, ["push", "issues", "pull_request"]],
    ]);
  });

  it("reuses one relay hook and deletes duplicate relay and legacy hooks", async () => {
    const client = makeClient([
      hook(1, HOOK_URL, ["push"]),
      hook(2, HOOK_URL, ["issues"]),
      hook(3, LEGACY_URL, ["pull_request"]),
    ]);

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["pull_request"],
      secret: "secret",
    });

    expect(result).toMatchObject({
      hookId: 1,
      migrated: true,
      deletedDuplicates: 2,
      events: ["push", "issues", "pull_request"],
    });
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update", "delete", "delete"]);
    expect(client.calls.slice(2).map((c) => c.hookId)).toEqual([2, 3]);
  });

  it("creates the relay hook before deleting the legacy hook when the update is refused", async () => {
    const client = makeClient([hook(9, LEGACY_URL, ["push"])]);
    client.updateHook = async () => {
      client.calls.push({ op: "update", hookId: 9 });
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["issues"],
      secret: "secret",
    });

    expect(result).toMatchObject({ created: true, migrated: true, events: ["push", "issues"] });
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update", "create", "delete"]);
    expect(client.calls[3]).toMatchObject({ op: "delete", hookId: 9 });
  });

  it("does not delete legacy hooks for retryable update failures", async () => {
    const client = makeClient([hook(9, LEGACY_URL, ["push"])]);
    client.updateHook = async () => {
      client.calls.push({ op: "update", hookId: 9 });
      throw Object.assign(new Error("rate limited"), { status: 403 });
    };

    await expect(
      subscribeGithubWebhook({
        client,
        hookUrl: HOOK_URL,
        legacyUrls: [RELAY_URL, LEGACY_URL],
        requestedEvents: ["issues"],
        secret: "secret",
      }),
    ).rejects.toThrow(/rate limited/);
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update"]);
  });

  it("creates a new hook when GitHub no longer has the one on the app's path", async () => {
    const client = makeClient([hook(11, HOOK_URL, ["push"])]);
    client.updateHook = async () => {
      client.calls.push({ op: "update", hookId: 11 });
      throw Object.assign(new Error("gone"), { status: 410 });
    };

    const result = await subscribeGithubWebhook({
      client,
      hookUrl: HOOK_URL,
      legacyUrls: [RELAY_URL, LEGACY_URL],
      requestedEvents: ["issues"],
      secret: "secret",
    });

    expect(result).toMatchObject({
      created: true,
      migrated: false,
      events: ["push", "issues"],
    });
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update", "create"]);
  });

  it("keeps the hook on the app's path when GitHub refuses the update", async () => {
    const canonical = hook(11, HOOK_URL, ["push"]);
    const client = makeClient([canonical]);
    client.updateHook = async () => {
      client.calls.push({ op: "update", hookId: 11 });
      throw Object.assign(new Error("invalid event"), { status: 422 });
    };
    client.createHook = async () => {
      client.calls.push({ op: "create" });
      throw Object.assign(new Error("invalid event"), { status: 422 });
    };

    await expect(
      subscribeGithubWebhook({
        client,
        hookUrl: HOOK_URL,
        legacyUrls: [RELAY_URL, LEGACY_URL],
        requestedEvents: ["pul_request"],
        secret: "secret",
      }),
    ).rejects.toThrow("invalid event");
    expect(client.calls.map((c) => c.op)).not.toContain("delete");
    expect(await client.listHooks()).toEqual([canonical]);
  });

  it("keeps the legacy hook when the relay hook cannot be created", async () => {
    const legacy = hook(9, LEGACY_URL, ["push", "issues"]);
    const client = makeClient([legacy]);
    client.updateHook = async () => {
      client.calls.push({ op: "update", hookId: 9 });
      throw Object.assign(new Error("validation failed"), { status: 422 });
    };
    client.createHook = async () => {
      client.calls.push({ op: "create" });
      throw new Error("create refused");
    };

    await expect(
      subscribeGithubWebhook({
        client,
        hookUrl: HOOK_URL,
        legacyUrls: [RELAY_URL, LEGACY_URL],
        requestedEvents: ["push"],
        secret: "secret",
      }),
    ).rejects.toThrow("create refused");
    expect(client.calls.map((c) => c.op)).toEqual(["list", "update", "create"]);
    expect(await client.listHooks()).toEqual([legacy]);
  });
});

describe("unsubscribeGithubWebhook", () => {
  it("deletes Rome's hooks on the app's GitHub path and on the URLs they used before", async () => {
    rs.stubEnv("PANTHEON_INSTANCE_ORIGIN", "https://acme.romeos.cc");
    const urls = await resolveGithubHookUrls({ get: async () => ({ depositUrl: RELAY_URL }) });
    expect(urls).toEqual({ hookUrl: HOOK_URL, legacyUrls: [RELAY_URL, LEGACY_URL] });
    const client = makeClient([
      hook(1, HOOK_URL),
      hook(2, RELAY_URL),
      hook(3, LEGACY_URL),
      hook(4, "https://other.example/webhook"),
    ]);

    const deleted = await unsubscribeGithubWebhook(client, [
      urls.hookUrl ?? "",
      ...urls.legacyUrls,
    ]);

    expect(deleted).toBe(3);
    expect(client.calls.slice(1).map((c) => c.hookId)).toEqual([1, 2, 3]);
  });

  it("deletes exact relay and legacy URL matches only", async () => {
    const client = makeClient([
      hook(1, RELAY_URL),
      hook(2, LEGACY_URL),
      hook(3, "https://other.example/webhook"),
    ]);

    const deleted = await unsubscribeGithubWebhook(client, [RELAY_URL, LEGACY_URL]);

    expect(deleted).toBe(2);
    expect(client.calls.map((c) => c.op)).toEqual(["list", "delete", "delete"]);
    expect(client.calls.slice(1).map((c) => c.hookId)).toEqual([1, 2]);
  });
});

describe("connector_github_subscribe action", () => {
  // Core's answer while GitHub is not connected by repository.
  const notByRepository = async () => ({
    status: "error",
    error: "github_app_not_connected: GitHub is not connected by repository.",
  });

  it("directs a disconnected GitHub subscription to the native connect card", async () => {
    readGithubOAuthToken.mockResolvedValueOnce(null);
    const deps = {
      appContext: {
        runAction: notByRepository,
        repositories: { settings: { get: async () => null, set: async () => {} } },
      },
    } as unknown as AppActionRuntimeDeps;
    const result = await createAction(config, deps).execute({
      repo: "acme/widgets",
      events: ["push"],
    });
    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`got ${result.status}`);
    expect(result.error).toContain('connect_service tool with {"kind":"github"}');
    expect(result.error).not.toMatch(/can.t be connected from here/);
  });

  it("fails before calling GitHub when the relay mailbox is missing", async () => {
    readGithubOAuthToken.mockResolvedValueOnce("gho_token");
    const deps = {
      appContext: {
        runAction: notByRepository,
        repositories: { settings: { get: async () => null, set: async () => {} } },
      },
    } as unknown as AppActionRuntimeDeps;

    const result = await createAction(config, deps).execute({
      repo: "acme/widgets",
      events: ["push"],
    });

    expect(result.status).toBe("error");
    if (result.status !== "error") throw new Error(`expected error, got ${result.status}`);
    expect(result.error).toMatch(/relay mailbox/i);
    expect(result.error).toMatch(/Relay health/);
  });

  it("follows a repository through Rome's GitHub App, touching no webhook, when connected by repository", async () => {
    const runAction = rs.fn(async () => ({ status: "ok", data: { repo: "acme/widgets" } }));
    const deps = {
      appContext: {
        db: {},
        runAction,
        repositories: {
          settings: {
            get: async () => ({ depositUrl: "https://relay.test/h/mailbox.signature" }),
            set: async () => {},
          },
        },
      },
    } as unknown as AppActionRuntimeDeps;
    const secret = rs.spyOn(SettingsStore.prototype, "get").mockResolvedValue("s".repeat(64));

    const result = await createAction(config, deps).execute({
      repo: "acme/widgets",
      events: ["pull_request"],
    });
    secret.mockRestore();

    expect(result).toMatchObject({
      status: "ok",
      data: {
        target: "acme/widgets",
        via: "github_app",
        topics: ["provider:event:github.pull_request"],
      },
    });
    expect(runAction).toHaveBeenCalledWith("core:github_app_watch", { repo: "acme/widgets" });
    expect(readGithubOAuthToken).not.toHaveBeenCalled();
  });
});

describe("connector_github_unsubscribe action", () => {
  it("ends a follow through Rome's GitHub App, touching no webhook, when connected by repository", async () => {
    const { createAction: createUnsubscribe } = await import(
      "./connector-github-unsubscribe/index.js"
    );
    const runAction = rs.fn(async () => ({ status: "ok", data: { removed: true } }));
    const deps = { appContext: { runAction } } as unknown as AppActionRuntimeDeps;

    const result = await createUnsubscribe(config, deps).execute({ repo: "acme/widgets" });

    expect(result).toEqual({
      status: "ok",
      data: { target: "acme/widgets", via: "github_app", removed: true },
    });
    expect(runAction).toHaveBeenCalledWith("core:github_app_watch", {
      repo: "acme/widgets",
      stop: true,
    });
    expect(readGithubOAuthToken).not.toHaveBeenCalled();
  });
});
