import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { CredentialRejected } from "../errors.js";
import { actionResultOf } from "../connection-actions.js";
import { heldAccount, acting } from "../test-fixtures.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";

const STORE = "acme.myshopify.com";
const PATH = "/admin/api/2026-10/graphql.json";
const ENDPOINT = `https://${STORE}${PATH}`;
const query = { path: PATH, method: "POST", body: { query: "{ shop { name } }" } };

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

function setup(answer: (url: URL, init: RequestInit) => Promise<Response>) {
  const fetch = rs.fn(answer);
  rs.stubGlobal("fetch", fetch);
  const act = acting(
    oauthDescriptor("shopify").adapter!.createClient(
      heldAccount(
        {
          material: { accessToken: "shpat_x" },
          expiresAt: "never",
        },
        { account: { id: STORE, name: STORE } },
      ),
    ),
  );
  const call = async (args: Record<string, unknown>) =>
    actionResultOf(await act.callTool!("call", args));
  return { fetch, call };
}

const ok = async () => json({ data: { shop: { name: "Acme" } } });

afterEach(() => {
  rs.unstubAllGlobals();
});

describe("Shopify call", () => {
  it("calls the connected store with its token, whatever headers the caller sends", async () => {
    const { fetch, call } = setup(ok);
    const result = await call({
      ...query,
      query: { a: true },
      headers: { Authorization: "Bearer stolen", "x-shopify-access-token": "other", "X-Own": "1" },
    });
    expect(result).toMatchObject({
      status: "ok",
      data: { status: 200, data: { data: { shop: { name: "Acme" } } } },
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

  it("sends a body that is already text as it is", async () => {
    const { fetch, call } = setup(ok);
    expect(await call({ ...query, body: "raw" })).toMatchObject({ status: "ok" });
    expect(fetch.mock.calls[0][1].body).toBe("raw");
  });

  it("refuses a host, another path and another method before the token is used", async () => {
    const { fetch, call } = setup(ok);
    for (const args of [
      { ...query, host: "other.myshopify.com" },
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
        error: expect.stringMatching(/^(Refusing to proxy: |Invalid arguments\. )/),
      });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a refusal, including one Shopify sends inside a 200", async () => {
    const failing = async (response: Response) => setup(async () => response).call(query);
    expect(await failing(json({ errors: "Down" }, 503))).toEqual({
      status: "error",
      error: `shopify API returned 503 for POST ${ENDPOINT}: {"errors":"Down"}`,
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
    const { call } = setup(async () => json({ errors: "Invalid API key" }, 401));
    await expect(call(query)).rejects.toBeInstanceOf(CredentialRejected);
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
