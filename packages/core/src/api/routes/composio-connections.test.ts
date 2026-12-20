// The Connections routes hand `composio:<service>` ids to Composio, and a
// Composio that cannot answer leaves the rest of the list standing.

import { Hono } from "hono";
import { afterEach, describe, expect, it, onTestFinished } from "@rstest/core";
import { ComposioConnections, type ComposioApi } from "../../connections/composio/index.js";
import { ROME_MANAGED_ALIAS } from "../../connections/composio/managed-accounts.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { makePasteTalk } from "../../connections/test-fixtures.js";
import { createTestDb } from "../../test/helpers.js";
import type { ApiDeps } from "../deps.js";
import { readComposioAccounts } from "./composio-connections.js";
import { connectionsRoutes } from "./connections.js";
import { setupsRoutes } from "./setups.js";

const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function makeApp(api: Partial<ComposioApi>, apiKey: string | null = "ak_test") {
  const { db, close } = createTestDb();
  openDbs.push(close);
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  registry.register(makePasteTalk().descriptor);
  const composio = new ComposioConnections({
    apiKey: async () => apiKey,
    project: async () => null,
    orgId: async () => null,
    api: () => api as ComposioApi,
  });
  const deps = { db, connectionRegistry: registry, composio } as ApiDeps;
  return new Hono().route("/", connectionsRoutes(deps)).route("/", setupsRoutes(deps));
}

const kindsOf = async (app: Hono) =>
  ((await (await app.request("/connections")).json()) as { kinds: { kind: string }[] }).kinds.map(
    (entry) => entry.kind,
  );

describe("Composio services on the Connections routes", () => {
  it("lists them beside Rome's own kinds", async () => {
    const kinds = await kindsOf(makeApp({ listAccounts: async () => [] }));
    expect(kinds).toContain("fake-telegram");
    expect(kinds).toContain("composio:linear");
    expect(kinds).not.toContain("composio:notion");
  });

  it("leaves them out, and keeps Rome's own, when Composio fails", async () => {
    const kinds = await kindsOf(
      makeApp({
        listAccounts: async () => {
          throw new Error("Composio is down");
        },
      }),
    );
    expect(kinds).toEqual(["fake-telegram"]);
  });

  it("starts one with the page to allow it, coming back to this Rome's own address", async () => {
    const saved = {
      origin: process.env.PANTHEON_INSTANCE_ORIGIN,
      loopback: process.env.ROME_LOOPBACK_CALLBACK_ORIGIN,
    };
    process.env.PANTHEON_INSTANCE_ORIGIN = "https://acme.romeos.cc";
    delete process.env.ROME_LOOPBACK_CALLBACK_ORIGIN;
    onTestFinished(() => {
      restoreEnv("PANTHEON_INSTANCE_ORIGIN", saved.origin);
      restoreEnv("ROME_LOOPBACK_CALLBACK_ORIGIN", saved.loopback);
    });
    const callbacks: string[] = [];
    const app = makeApp({
      ensureAuthConfig: async () => "ac_1",
      listByToolkit: async () => [],
      createLink: async ({ callbackUrl }) => {
        callbacks.push(callbackUrl);
        return { redirectUrl: "https://connect.composio.dev/link/abc" };
      },
    });
    const res = await app.request("http://rome.example/connections/composio%3Alinear/start", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      state: { status: "awaiting-redirect", url: "https://connect.composio.dev/link/abc" },
    });
    expect(callbacks).toEqual(["https://acme.romeos.cc/settings/connections"]);
  });

  it("refuses to start one while signed out, and one it does not offer", async () => {
    const signedOut = await makeApp({}, null).request("/connections/composio%3Alinear/start", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(signedOut.status).toBe(409);
    const unknown = await makeApp({}).request("/connections/composio%3Agmail/start", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(unknown.status).toBe(404);
  });

  it("disconnects one through Composio, from this site only", async () => {
    const deleted: string[] = [];
    const app = makeApp({
      listByToolkit: async () => [{ id: "ca_1", alias: ROME_MANAGED_ALIAS, status: "ACTIVE" }],
      deleteAccount: async (id) => {
        deleted.push(id);
      },
    });
    const crossSite = await app.request("/connections/composio%3Anotion", { method: "DELETE" });
    expect(crossSite.status).toBe(403);
    const res = await app.request("/connections/composio%3Anotion", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(deleted).toEqual(["ca_1"]);
  });

  it("goes on without Composio when it does not answer within the deadline", async () => {
    const composio = new ComposioConnections({
      apiKey: async () => "ak_test",
      project: async () => null,
      orgId: async () => null,
      api: () => ({ listAccounts: () => new Promise(() => {}) }) as unknown as ComposioApi,
    });
    expect(await readComposioAccounts({ composio } as ApiDeps, 10)).toBeNull();
  });
});
