import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { parseConnectionRequired } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import type { ConnectionRegistry } from "../registry.js";
import { registerConnectionTools } from "../tool.js";
import { SHOPIFY_CALL_ACTION, SHOPIFY_TOOLS } from "./actions.js";
import { createShopifyActor } from "./api.js";
import { acting } from "../test-fixtures.js";

const STORE = "acme.myshopify.com";
const PATH = "/admin/api/2026-10/graphql.json";
const ENDPOINT = `https://${STORE}${PATH}`;
const query = { path: PATH, method: "POST", body: { query: "{ shop { name } }" } };

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

function setup(answer: (url: URL, init: RequestInit) => Promise<Response>, entries?: unknown[]) {
  const fetch = rs.fn(answer);
  rs.stubGlobal("fetch", fetch);
  const act = acting(
    createShopifyActor({ material: { accessToken: "shpat_x" }, expiresAt: "never" }),
  );
  const actions = new ActionRegistryImpl();
  registerConnectionTools(actions, SHOPIFY_TOOLS, {
    find: () => entries ?? [{ id: "shopify-1", state: () => "working", act }],
    grantOf: async () => ({ profile: { login: STORE } }),
  } as unknown as ConnectionRegistry);
  const call = (args: Record<string, unknown>) => actions.get(SHOPIFY_CALL_ACTION)!.execute(args);
  return { actions, fetch, call };
}

const ok = async () => json({ data: { shop: { name: "Acme" } } });

afterEach(() => {
  rs.unstubAllGlobals();
});

describe("Shopify call", () => {
  it("stays out of what agents are offered", () => {
    const { actions } = setup(ok);
    expect(actions.getForAgent(["*"])).toEqual([]);
  });

  it("calls the connected store with its token, whatever headers the caller sends", async () => {
    const { fetch, call } = setup(ok);
    const result = await call({
      ...query,
      query: { a: true },
      headers: { Authorization: "Bearer stolen", "x-shopify-access-token": "other", "X-Own": "1" },
    });
    expect(result).toMatchObject({
      status: "ok",
      data: { status: 200, data: { data: { shop: { name: "Acme" } } }, connectionId: "shopify-1" },
    });
    const [url, init] = fetch.mock.calls[0];
    const headers = init.headers as Headers;
    expect(String(url)).toBe(`${ENDPOINT}?a=true`);
    expect(headers.get("X-Shopify-Access-Token")).toBe("shpat_x");
    expect(headers.get("Authorization")).toBeNull();
    expect(headers.get("X-Own")).toBe("1");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(query.body);
  });

  it("accepts the connected store as host, and a body that is already text", async () => {
    const { fetch, call } = setup(ok);
    expect(
      await call({ ...query, host: `https://${STORE.toUpperCase()}/`, body: "raw" }),
    ).toMatchObject({ status: "ok" });
    expect(fetch.mock.calls[0][1].body).toBe("raw");
  });

  it("refuses another host, another path and another method before the token is used", async () => {
    const { fetch, call } = setup(ok);
    for (const args of [
      { ...query, host: "other.myshopify.com" },
      { ...query, host: "evil.example.com" },
      { ...query, host: "" },
      { ...query, host: "https://" },
      { ...query, host: `${STORE}@evil.example.com` },
      { ...query, path: `https://${STORE}${PATH}` },
      { ...query, path: "admin/api/2026-10/graphql.json" },
      { ...query, path: "/admin/api/2026-10/products.json" },
      { ...query, path: `${PATH}/extra` },
      { ...query, path: "/admin/api/2026-10/../2026-10/products.json" },
      { ...query, path: "/admin/api/2026-10/%2e%2e/products.json" },
      { ...query, path: "/api/2026-10/graphql.json" },
      { ...query, path: "/admin/api/latest/graphql.json" },
      { ...query, method: "GET" },
      { ...query, method: "DELETE" },
    ]) {
      expect(await call(args)).toMatchObject({
        status: "error",
        error: expect.stringMatching(/^Refusing to proxy: /),
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tells a missing connection from a broken one", async () => {
    const error = async (entries: unknown[]) => {
      const result = await setup(ok, entries).call(query);
      if (result.status !== "error") throw new Error("expected an error");
      return result.error;
    };
    const missing = await error([]);
    expect(missing).toMatch(/^shopify_not_connected: /);
    expect(parseConnectionRequired(missing)).toMatchObject({
      kind: "shopify",
      state: "not_connected",
      connect: "connect_service",
    });
    const broken = await error([{ id: "shopify-1", state: () => "broken", act: null }]);
    expect(broken).toMatch(/^shopify_connection_broken: /);
    expect(parseConnectionRequired(broken)).toMatchObject({ state: "broken", connect: "settings" });
  });

  it("reports a refusal, including one Shopify sends inside a 200", async () => {
    const failing = async (response: Response) => setup(async () => response).call(query);
    expect(await failing(json({ errors: "Invalid API key" }, 401))).toEqual({
      status: "error",
      error: `shopify API returned 401 for POST ${ENDPOINT}: {"errors":"Invalid API key"}`,
    });
    expect(await failing(json({ errors: [{ message: "Throttled" }] }))).toEqual({
      status: "error",
      error: `shopify API returned errors for POST ${ENDPOINT}: [{"message":"Throttled"}]`,
    });
    const rejected = { productUpdate: { product: null, userErrors: [{ message: "blank" }] } };
    expect(await failing(json({ data: rejected }))).toMatchObject({
      status: "error",
      error: expect.stringContaining("blank"),
    });
    const accepted = { productUpdate: { product: { id: "1" }, userErrors: [] } };
    expect(await failing(json({ data: accepted }))).toMatchObject({ status: "ok" });
  });

  it("hands a refused token to the connection, which renews it", async () => {
    setup(async () => json({ errors: "Invalid API key" }, 401));
    const act = acting(
      createShopifyActor({ material: { accessToken: "shpat_x" }, expiresAt: "never" }),
    );
    await expect(
      act.invoke({ operation: "call", input: { ...query, host: STORE } }),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });

  it("says a mutation's outcome is unknown when the store does not answer", async () => {
    const { call } = setup(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect(await call(query)).toMatchObject({
      status: "error",
      error: expect.stringMatching(/^Shopify proxy call failed: .*outcome is unknown/),
    });
  });

  it("never follows a redirect, so the token can't reach another host", async () => {
    const servers: Server[] = [];
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler);
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const received: IncomingHttpHeaders[] = [];
    const outside = await listen((req, res) => {
      received.push(req.headers);
      res.end("{}");
    });
    const store = await listen((_req, res) => {
      res.writeHead(302, { Location: `${outside}/collect` });
      res.end();
    });
    const realFetch = globalThis.fetch;
    const { call } = setup((url, init) => realFetch(`${store}${url.pathname}`, init));
    expect(await call(query)).toMatchObject({
      status: "error",
      error: expect.stringContaining("returned 302"),
    });
    expect(received).toEqual([]);
    await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  });
});
