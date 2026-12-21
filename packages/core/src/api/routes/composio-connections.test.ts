// The Connections routes hand `composio:<service>` ids to Rome Cloud's
// Composio gateway, and a gateway that cannot answer leaves the rest of the
// list standing.

import { Hono } from "hono";
import { afterEach, describe, expect, it } from "@rstest/core";
import { ComposioConnections } from "../../composio/index.js";
import {
  type ComposioGateway,
  ComposioGatewayError,
  RomeCloudUnlinkedError,
} from "../../composio/gateway.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { makePasteTalk } from "../../connections/test-fixtures.js";
import { createTestDb } from "../../test/helpers.js";
import type { ApiDeps } from "../deps.js";
import { composioSource } from "./composio-connections.js";
import { connectionsRoutes } from "./connections.js";
import { setupsRoutes } from "./setups.js";

const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

type Answer = (method: string, path: string, body?: unknown) => unknown;

function makeApp(answer: Answer) {
  const { db, close } = createTestDb();
  openDbs.push(close);
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  registry.register(makePasteTalk().descriptor);
  const calls: string[] = [];
  const gateway: ComposioGateway = {
    call: async <T>(method: string, path: string, body?: unknown) => {
      calls.push(`${method} ${path}`);
      return (await answer(method, path, body)) as T;
    },
  };
  const deps: Partial<ApiDeps> = {
    db,
    connectionRegistry: registry,
    connectionSources: [composioSource(new ComposioConnections(gateway))],
  };
  const app = new Hono()
    .route("/", connectionsRoutes(deps as ApiDeps))
    .route("/", setupsRoutes(deps as ApiDeps));
  return { app, calls };
}

const kindsOf = async (app: Hono) =>
  ((await (await app.request("/connections")).json()) as { kinds: { kind: string }[] }).kinds.map(
    (entry) => entry.kind,
  );

const noAccounts: Answer = () => ({ accounts: [] });

describe("Composio services on the Connections routes", () => {
  it("lists them beside Rome's own kinds", async () => {
    const kinds = await kindsOf(makeApp(noAccounts).app);
    expect(kinds).toContain("fake-telegram");
    expect(kinds).toContain("composio:linear");
    expect(kinds).not.toContain("composio:notion");
  });

  it("leaves them out, and keeps Rome's own, when the gateway fails", async () => {
    const { app } = makeApp(() => {
      throw new ComposioGatewayError(502, "composio_unavailable");
    });
    expect(await kindsOf(app)).toEqual(["fake-telegram"]);
  });

  it("starts one with the gateway's page to allow it", async () => {
    const { app, calls } = makeApp((method) =>
      method === "GET"
        ? { accounts: [] }
        : { redirectUrl: "https://connect.composio.dev/link/abc", account: "ca_1" },
    );
    const res = await app.request("/connections/composio%3Alinear/start", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      state: { status: "awaiting-redirect", url: "https://connect.composio.dev/link/abc" },
    });
    expect(calls).toEqual(["GET /v1/connections", "POST /v1/connections"]);
  });

  it("starts one when the request body is JSON null", async () => {
    const { app } = makeApp((method) =>
      method === "GET"
        ? { accounts: [] }
        : { redirectUrl: "https://connect.composio.dev/link/abc" },
    );
    const res = await app.request("/connections/composio%3Alinear/start", {
      method: "POST",
      headers: { ...SAME_ORIGIN, "content-type": "application/json" },
      body: "null",
    });
    expect(res.status).toBe(200);
  });

  it("refuses to start one while Rome Cloud is not linked, and one it does not offer", async () => {
    const unlinked = await makeApp(() => {
      throw new RomeCloudUnlinkedError();
    }).app.request("/connections/composio%3Alinear/start", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(unlinked.status).toBe(409);
    const unknown = await makeApp(noAccounts).app.request("/connections/composio%3Agmail/start", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(unknown.status).toBe(404);
  });

  it("disconnects one through the gateway, from this site only", async () => {
    const { app, calls } = makeApp((method) =>
      method === "GET"
        ? { accounts: [{ account: "ca_1", toolkit: "notion", status: "ACTIVE" }] }
        : { removed: 0 },
    );
    const crossSite = await app.request("/connections/composio%3Anotion", { method: "DELETE" });
    expect(crossSite.status).toBe(403);
    const res = await app.request("/connections/composio%3Anotion", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(res.status).toBe(200);
    expect(calls).toContain("DELETE /v1/connections/ca_1");
  });

  it("goes on without Composio when the gateway does not answer within the deadline", async () => {
    const composio = new ComposioConnections({ call: () => new Promise(() => {}) });
    expect(await composioSource(composio, 10).kinds()).toEqual([]);
  });
});
