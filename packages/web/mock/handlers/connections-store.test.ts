import { describe, expect, it } from "@rstest/core";
import { getResponse } from "msw";
import type { Kind } from "@/lib/connections-api";
import { connectionKindHandlers } from "./connections-store";

const BASE = "http://localhost";

async function send(method: string, path: string) {
  const response = await getResponse(
    connectionKindHandlers,
    new Request(`${BASE}${path}`, { method }),
    { baseUrl: BASE },
  );
  return response!;
}

async function listed() {
  const body = (await (await send("GET", "/api/connections")).json()) as {
    kinds: Kind[];
    connections: { id: string | null; connectionKind: string; status: unknown; connect: unknown }[];
  };
  return body;
}

describe("the mock's connections by kind", () => {
  it("keeps kinds and connections in step through disconnect and connect", async () => {
    const before = await listed();
    const app = before.kinds.find((kind) => kind.kind === "github_app")!;
    const id = app.accounts[0]!.id;

    expect((await send("DELETE", `/api/connections/${id}`)).status).toBe(200);
    const gone = await listed();
    expect(gone.kinds.find((kind) => kind.kind === "github_app")?.accounts ?? []).toEqual([]);
    const placeholder = gone.connections.find((entry) => entry.connectionKind === "github_app")!;
    expect(placeholder.status).toBeNull();

    expect((await send("POST", "/api/connections/github_app/start")).status).toBe(200);
    const back = await listed();
    const [account] = back.kinds.find((kind) => kind.kind === "github_app")!.accounts;
    const connection = back.connections.find((entry) => entry.id === account!.id)!;
    expect(account!.status).toEqual(connection.status);
    expect(account!.status).toEqual({ state: "working" });
  });

  it("gives a Composio service its access again, with no name of its own", async () => {
    const broken = (await listed()).kinds.find((kind) => kind.kind === "composio:linear")!;
    expect(broken.accounts[0]).toMatchObject({ name: null, status: { state: "broken" } });

    await send("POST", `/api/connections/${encodeURIComponent("composio:linear")}/start`);
    const fixed = (await listed()).kinds.find((kind) => kind.kind === "composio:linear")!;
    expect(fixed.accounts[0]!.status).toEqual({ state: "working" });
    expect(fixed.connect).toBeNull();
  });

  it("still says how to sign in to Shopify once it holds a store, as core does", async () => {
    const stores = async () =>
      (await listed()).connections.filter((entry) => entry.connectionKind === "shopify");
    const [{ connect }] = await stores();
    expect(connect).toMatchObject({ available: true });

    await send("POST", "/api/connections/shopify/start");
    await send("POST", "/api/connections/shopify/start");
    expect(await stores()).toMatchObject([{ connect }, { connect }]);
  });

  it("offers no Composio account of a service Rome connects itself", async () => {
    const kinds = (await listed()).kinds.map((kind) => kind.kind);
    expect(kinds).not.toContain("composio:discord");
    expect(kinds).not.toContain("composio:linkedin");
    expect(kinds).not.toContain("composio:notion");
  });
});
