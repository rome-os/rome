// Services added by their address, through the routes a page calls. The ledger,
// the registry, the setups and the connector layer run for real. The access to
// the service is a fake, except where a test names a stand-in MCP server.

import { resetFeatureGates, setGateOverride } from "@rome-os/libs/feature-flags";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { Hono } from "hono";
import type { ApiDeps } from "../deps.js";
import { connectionsRoutes } from "./connections.js";
import { setupsRoutes } from "./setups.js";
import { addedServices } from "../../db/schema/system.js";
import { createTestDb } from "../../test/db.js";
import { ADD_BY_URL_GATE } from "../kinds-on-trial.js";
import { type AddedServiceAccess, RomeAddedServices } from "../../connections/added-services.js";
import { RomeConnectors } from "../../connections/connectors/connectors.js";
import { remoteMcp } from "../../connections/mcp/service.js";
import { signIn } from "../../connections/mcp/sign-in.js";
import { standInMcpServer } from "../../connections/mcp/stand-in-server.js";
import { oauthDescriptor } from "../../connections/oauth/test-descriptor.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { SetupManager } from "../../connections/setup/manager.js";
import { signedInAccounts } from "../../connections/signed-in-accounts.js";

const DOCS = "https://mcp.example.com/docs?key=s3cret";
const WIKI = "https://mcp.example.com/wiki?key=s3cret";

let test: ReturnType<typeof createTestDb>;
beforeEach(() => setGateOverride(ADD_BY_URL_GATE, true));
afterEach(() => {
  resetFeatureGates();
  test.close();
});

function world(real?: AddedServiceAccess) {
  test = createTestDb();
  const { db } = test;
  let toolName = "search";
  const called: string[] = [];
  const answers: string[] = [];
  const access: AddedServiceAccess = real ?? {
    signIn: (address, interact) =>
      Effect.gen(function* () {
        const { key } = yield* interact.prompt({
          fields: [{ name: "key", label: "Key", secret: true }],
        });
        if (key === "wrong") return yield* Effect.fail(new Error("The service refused the key."));
        return {
          credential: { material: { key }, expiresAt: "never" as const },
          tools: [{ name: toolName, inputSchema: { type: "object" }, rome: { timeoutMs: 5 } }],
          reportedName: address === DOCS ? "Docs" : undefined,
        };
      }),
    serviceOf: (its) => ({
      ...its,
      renew: ({ credential }) => Effect.succeed(credential),
      events: [],
      open: ({ address, credential }) => ({
        callTool: (name) =>
          Effect.sync(() => {
            called.push(`${name} ${address} ${credential.material.key}`);
            return { content: [{ type: "text", text: "ok" }] };
          }),
        close: Effect.void,
      }),
    }),
  };

  /** Rome as it starts over the same database. */
  async function start() {
    const registry: ConnectionRegistry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(db),
      onEvent: (tx, event) => {
        if (event.kind === "disconnected") added.remove(tx, event.connection.connectionKind);
      },
    });
    registry.register(oauthDescriptor("notion"));
    const added = new RomeAddedServices({ db, registry, access });
    added.registerAll();
    await registry.load();
    const setupManager = new SetupManager({ registry, addedServices: added });
    const deps = { db, connectionRegistry: registry, setupManager, addedServices: added };
    const app = new Hono();
    app.route("/", setupsRoutes(deps as unknown as ApiDeps));
    app.route("/", connectionsRoutes(deps as unknown as ApiDeps));
    const send = async (method: string, path: string, body?: unknown) => {
      const response = await app.request(path, {
        method,
        headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      answers.push(text);
      return { status: response.status, body: JSON.parse(text) };
    };
    const add = (address: string) => send("POST", "/connections/added", { address });
    const input = (cid: string, given: Record<string, string>) =>
      send("POST", `/setups/${cid}/input`, { answers: given });
    const ended = async (cid: string) => {
      let state = (await send("GET", `/setups/${cid}`)).body.state;
      while (state.status === "presenting") {
        await new Promise((resolve) => setTimeout(resolve, 5));
        state = (await send("GET", `/setups/${cid}`)).body.state;
      }
      return state;
    };
    const connect = async (address: string, name: string) => {
      const { cid } = (await add(address)).body;
      await input(cid, { key: "k1" });
      await input(cid, { name });
      return ended(cid);
    };
    const connectors = new RomeConnectors({
      accounts: signedInAccounts(registry),
      claimApproval: async () => false,
      offersCard: () => false,
    });
    const listed = async () => {
      const { kinds, connections } = (await send("GET", "/connections")).body;
      return [...kinds, ...connections]
        .map((each) => each.kind ?? each.connectionKind)
        .filter((kind) => kind !== "notion");
    };
    const kinds = () => registry.registeredKinds().filter((kind) => kind !== "notion");
    return { registry, connectors, send, add, input, ended, connect, listed, kinds };
  }
  const rows = () => db.select().from(addedServices).all();
  return {
    db,
    start,
    rows,
    called,
    answers,
    changeTool: (name: string) => {
      toolName = name;
    },
  };
}

type Rome = Awaited<ReturnType<ReturnType<typeof world>["start"]>>;
const call = ({ connectors }: Rome, service: string, account: string, tool = "search") =>
  Effect.runPromise(connectors.callTool({ service, account, tool, args: {} }));

it("connects two services on one host, and has both after a restart", async () => {
  const w = world();
  let rome = await w.start();
  expect(await rome.connect(DOCS, "公司文档")).toMatchObject({ status: "done" });
  expect(await rome.connect(WIKI, "Wiki")).toMatchObject({ status: "done" });

  for (const again of [false, true]) {
    if (again) rome = await w.start();
    const idOf = (name: string) =>
      rome.connectors.services().find(({ label }) => label === name)!.id;
    const [docs, wiki] = [idOf("公司文档"), idOf("Wiki")];
    expect(docs).toMatch(/^mcp\.example\.com_[0-9a-z]{6}$/);
    expect(wiki).toMatch(/^mcp\.example\.com_[0-9a-z]{6}$/);
    expect(wiki).not.toBe(docs);
    expect(rome.connectors.list()).toEqual([
      { service: docs, account: "公司文档", state: "working" },
      { service: wiki, account: "Wiki", state: "working" },
    ]);
    expect(rome.connectors.tools()).toMatchObject([
      { service: docs, name: "search", timeoutMs: 5 },
      { service: wiki, name: "search", timeoutMs: 5 },
    ]);
    w.called.length = 0;
    await call(rome, wiki, "Wiki");
    await call(rome, docs, "公司文档");
    expect(w.called).toEqual([`search ${WIKI} k1`, `search ${DOCS} k1`]);
  }
});

it("shows nothing of a try and keeps nothing of one that ends without a connection", async () => {
  const w = world();
  const rome = await w.start();
  const cancelled = (await rome.add(DOCS)).body;
  expect(cancelled.state).toMatchObject({ status: "awaiting-input" });
  expect(await rome.listed()).toEqual([]);
  expect(rome.connectors.services()).toMatchObject([{ id: "notion" }]);
  await rome.send("POST", `/setups/${cancelled.cid}/cancel`);

  const failed = (await rome.add(WIKI)).body;
  await rome.input(failed.cid, { key: "wrong" });
  expect(await rome.ended(failed.cid)).toEqual({
    status: "failed",
    reason: "The service refused the key.",
  });
  await expect.poll(rome.kinds).toEqual([]);
  expect(w.rows()).toEqual([]);
  expect(rome.registry.all()).toEqual([]);
});

it("keeps a try running when another at the same address is started over", async () => {
  const w = world();
  const rome = await w.start();
  const first = (await rome.add(DOCS)).body;
  const [kind] = rome.kinds();
  const second = (await rome.send("POST", `/connections/${kind}/start`, { force: true })).body;
  expect(second.cid).not.toBe(first.cid);
  expect(await rome.ended(first.cid)).toEqual({ status: "cancelled" });
  await rome.input(second.cid, { key: "k1" });
  await rome.input(second.cid, { name: "Docs" });
  expect(await rome.ended(second.cid)).toMatchObject({ status: "done" });
  expect(rome.connectors.list()).toMatchObject([{ account: "Docs", state: "working" }]);
});

it("refuses an address it has, and gives it the same id once it was removed", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "公司文档");
  const [{ id }] = w.rows();
  const again = await rome.add(` ${DOCS}#part `);
  expect(again.status).toBe(409);
  expect(again.body.error).toContain("公司文档");

  await rome.send("DELETE", `/connections/${rome.registry.all()[0].id}`);
  expect([w.rows(), rome.kinds(), await rome.listed()]).toEqual([[], [], []]);
  await rome.connect(DOCS, "Docs");
  expect(w.rows()).toMatchObject([{ id, name: "Docs" }]);
});

it("gives another id when a service at another address holds the first", async () => {
  const w = world();
  let rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const [{ id }] = w.rows();
  w.db.update(addedServices).set({ address: WIKI }).where(eq(addedServices.id, id)).run();
  rome = await w.start();
  await rome.connect(DOCS, "More docs");
  const [, other] = w.rows();
  expect(other.id).toMatch(/^mcp\.example\.com_[0-9a-z]{6}$/);
  expect(other.id).not.toBe(id);
});

it.each([
  "",
  "mcp.example.com",
  "http://mcp.example.com/s3cret",
  "ftp://localhost/s3cret",
  "https://me:s3cret@mcp.example.com/",
])("refuses %j as an address", async (address) => {
  const w = world();
  const rome = await w.start();
  const refused = await rome.add(address);
  expect(refused.status).toBe(400);
  expect(JSON.stringify(refused.body)).not.toContain("s3cret");
  expect(rome.kinds()).toEqual([]);
});

it.each([
  "http://localhost:8080/mcp",
  "http://127.0.0.1/mcp",
  "http://[::1]/mcp",
])("connects to this computer at %s", async (address) => {
  const rome = await world().start();
  expect((await rome.add(address)).status).toBe(200);
});

it("asks for a name until it is one that no other service has", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(WIKI, "Wiki");
  const { cid } = (await rome.add(DOCS)).body;
  const asked = await rome.input(cid, { key: "k1" });
  expect(asked.body.state.form.fields).toMatchObject([{ name: "name", value: "Docs" }]);
  for (const name of ["", "  ", "x".repeat(41), "a\nb", "a\u200bb", "wIKI", "notion"]) {
    const { state } = (await rome.input(cid, { name })).body;
    expect([name, state.status, typeof state.error]).toEqual([name, "awaiting-input", "string"]);
  }
  await rome.input(cid, { name: "文".repeat(40) });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
});

it("starts the name from the host when the service gives none", async () => {
  const rome = await world().start();
  const { cid } = (await rome.add(WIKI)).body;
  const asked = await rome.input(cid, { key: "k1" });
  const { fields } = asked.body.state.form;
  expect(fields).toMatchObject([{ value: "mcp.example.com" }]);
  // Without a sign-in page there is no account to ask for.
  expect(fields).toHaveLength(1);
});

it("keeps the name and the account at a reconnect, and takes the new tools", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "公司文档");
  const [{ id }] = w.rows();
  w.changeTool("find");
  const connection = rome.registry.all()[0].id;
  const { cid } = (await rome.send("POST", `/connections/${connection}/start`)).body;
  await rome.input(cid, { key: "k2" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  await call(rome, id, "公司文档", "find");
  expect(w.called).toEqual([`find ${DOCS} k2`]);
  expect(w.rows()).toMatchObject([{ id, name: "公司文档", address: DOCS }]);
});

it("moves a service to a new address at a reconnect, and its saved calls with it", async () => {
  const w = world();
  let rome = await w.start();
  await rome.connect(DOCS, "公司文档");
  const [{ id }] = w.rows();
  const [listed] = (await rome.send("GET", "/connections")).body.kinds;
  const start = listed.accounts[0].changeAddress.start.replace("/api", "");
  const moved = "https://mcp.example.org/docs?key=s3cret";
  w.changeTool("find");

  const { cid } = (await rome.send("POST", start, { address: ` ${moved}#part ` })).body;
  await call(rome, id, "公司文档");
  expect(w.called).toEqual([`search ${DOCS} k1`]);
  await rome.input(cid, { key: "k2" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  expect(w.rows()).toMatchObject([{ id, name: "公司文档", address: moved }]);

  for (const again of [false, true]) {
    if (again) rome = await w.start();
    w.called.length = 0;
    await call(rome, id, "公司文档", "find");
    expect(w.called).toEqual([`find ${moved} k2`]);
    const { kinds } = (await rome.send("GET", "/connections")).body;
    expect(kinds).toMatchObject([{ kind: id, name: "公司文档", host: "mcp.example.org" }]);
  }
  expect(w.answers.join("\n")).not.toContain("s3cret");
});

it("keeps the old address and its credential when a move does not finish", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const [{ id }] = w.rows();
  const start = `/connections/${rome.registry.all()[0].id}/start`;

  const failed = (await rome.send("POST", start, { address: WIKI })).body;
  await rome.input(failed.cid, { key: "wrong" });
  expect(await rome.ended(failed.cid)).toMatchObject({ status: "failed" });
  const cancelled = (await rome.send("POST", start, { address: WIKI })).body;
  await rome.send("POST", `/setups/${cancelled.cid}/cancel`);

  await call(rome, id, "Docs");
  expect(w.called).toEqual([`search ${DOCS} k1`]);
  expect(w.rows()).toMatchObject([{ id, address: DOCS }]);
});

it("refuses a move to an address that is none or that another service has", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const start = `/connections/${rome.registry.all()[0].id}/start`;
  expect(
    (await rome.send("POST", start, { address: "http://mcp.example.com/s3cret" })).status,
  ).toBe(400);
  expect((await rome.send("POST", "/connections/notion/start", { address: WIKI })).status).toBe(
    400,
  );

  // Both try the same address, and the other connects first.
  const { cid } = (await rome.send("POST", start, { address: WIKI })).body;
  await rome.connect(WIKI, "Wiki");
  await rome.input(cid, { key: "k2" });
  const taken = "This address is already connected as Wiki.";
  expect(await rome.ended(cid)).toEqual({ status: "failed", reason: taken });
  expect(await rome.send("POST", start, { address: WIKI })).toMatchObject({
    status: 409,
    body: { error: taken },
  });
  expect(w.rows()).toMatchObject([{ address: DOCS }, { address: WIKI }]);
  await call(rome, w.rows()[0].id, "Docs");
  expect(w.called).toEqual([`search ${DOCS} k1`]);
  expect(w.answers.join("\n")).not.toContain("s3cret");
});

it("starts a reconnect over when it is asked for another address", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const start = `/connections/${rome.registry.all()[0].id}/start`;
  const first = (await rome.send("POST", start)).body;
  const second = (await rome.send("POST", start, { address: WIKI })).body;
  expect(second).toMatchObject({ reattached: false });
  expect(await rome.ended(first.cid)).toEqual({ status: "cancelled" });
  expect((await rome.send("POST", start, { address: WIKI })).body).toMatchObject({
    cid: second.cid,
    reattached: true,
  });
});

it("saves no credential when the record cannot be saved, and never says the address", async () => {
  const w = world();
  const rome = await w.start();
  w.db.run(
    sql`CREATE TRIGGER full BEFORE INSERT ON added_services BEGIN SELECT RAISE(ABORT, 'full'); END`,
  );
  expect(await rome.connect(DOCS, "Docs")).toMatchObject({ status: "failed" });
  expect(rome.registry.all()).toEqual([]);
  await expect.poll(rome.kinds).toEqual([]);

  w.db.run(sql`DROP TRIGGER full`);
  await rome.connect(DOCS, "Docs");
  const { kinds } = (await rome.send("GET", "/connections")).body;
  expect(kinds).toMatchObject([{ name: "Docs", host: "mcp.example.com", connect: null }]);
  await rome.send("GET", `/connections/${rome.registry.all()[0].id}`);
  await rome.add(DOCS);
  expect(w.answers.join("\n")).not.toContain("s3cret");
});

it("offers to add one only where its feature gate is on, and keeps those there are", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const offered = async () => (await rome.send("GET", "/connections")).body.addByUrl;
  expect(await offered()).toEqual({ start: "/api/connections/added" });

  setGateOverride(ADD_BY_URL_GATE, false);
  expect(await offered()).toBeUndefined();
  expect((await rome.add(WIKI)).status).toBe(404);
  const connection = rome.registry.all()[0].id;
  const { cid } = (await rome.send("POST", `/connections/${connection}/start`)).body;
  await rome.input(cid, { key: "k2" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  await call(rome, w.rows()[0].id, "Docs");
  expect(w.called).toEqual([`search ${DOCS} k2`]);
});

it("asks for the account after a sign-in on the server's page, and keeps it at a reconnect", async () => {
  const server = await standInMcpServer({ signIn: "page" });
  try {
    const w = world({
      signIn: (address, interact, ctx) =>
        signIn({ address, returnTo: "http://localhost:3000/callback" }, interact, ctx),
      serviceOf: remoteMcp,
    });
    const rome = await w.start();
    const { cid } = (await rome.add(server.address)).body;
    const signInOnPage = async (setup: string) => {
      const { status, url } = await rome.ended(setup);
      expect(status).toBe("awaiting-redirect");
      const back = await rome.send("POST", "/setups/return", server.consent(url));
      expect(back.body).toMatchObject({ matched: true, accepted: true });
      return rome.ended(setup);
    };
    const { form } = await signInOnPage(cid);
    const [name, account] = form.fields;
    expect([name.name, account.name]).toEqual(["name", "account"]);
    expect(account.value).toBe(name.value);

    // A refused name keeps the account given with it.
    const refused = (await rome.input(cid, { name: "notion", account: "yu@acme.example" })).body;
    expect(refused.state.form.fields).toMatchObject([
      { value: "notion" },
      { value: "yu@acme.example" },
    ]);
    for (const wrong of ["", " ", "a\nb", "x".repeat(101)]) {
      const { state } = (await rome.input(cid, { name: "Docs", account: wrong })).body;
      expect([wrong, state.status, state.error]).toEqual([
        wrong,
        "awaiting-input",
        expect.stringContaining("account"),
      ]);
    }
    await rome.input(cid, { name: "Docs", account: " yu@acme.example " });
    expect(await rome.ended(cid)).toMatchObject({ status: "done" });
    const [{ id }] = w.rows();
    const accounts = [{ service: id, account: "yu@acme.example", state: "working" }];
    expect(rome.connectors.list()).toEqual(accounts);
    expect(await call(rome, id, "yu@acme.example")).toMatchObject({
      content: [{ type: "text", text: "search ran" }],
    });

    const connection = rome.registry.all()[0].id;
    const again = (await rome.send("POST", `/connections/${connection}/start`)).body;
    expect(await signInOnPage(again.cid)).toMatchObject({ status: "done" });
    expect(rome.connectors.list()).toEqual(accounts);
    expect(w.rows()).toMatchObject([{ id, name: "Docs" }]);
  } finally {
    await server.close();
  }
});

it("signs in at a reconnect when a server without a sign-in refuses the calls", async () => {
  const server = await standInMcpServer({ signIn: "optional" });
  server.callsNeedSignIn = true;
  try {
    const w = world({
      signIn: (address, interact, ctx) =>
        signIn({ address, returnTo: "http://localhost:3000/callback" }, interact, ctx),
      serviceOf: remoteMcp,
    });
    const rome = await w.start();
    const { cid } = (await rome.add(server.address)).body;
    expect((await rome.ended(cid)).form.fields).toMatchObject([{ name: "sign_in" }]);
    await rome.input(cid, { sign_in: "no" });
    expect((await rome.ended(cid)).form.fields).toMatchObject([{ name: "name" }]);
    await rome.input(cid, { name: "Docs" });
    expect(await rome.ended(cid)).toMatchObject({ status: "done" });
    const [{ id }] = w.rows();
    await expect(call(rome, id, "Docs")).rejects.toThrow("refused its sign-in");
    await expect.poll(() => rome.connectors.list()).toMatchObject([{ state: "needs_sign_in" }]);

    const connection = rome.registry.all()[0].id;
    const again = (await rome.send("POST", `/connections/${connection}/start`)).body;
    const { status, url } = await rome.ended(again.cid);
    expect(status).toBe("awaiting-redirect");
    await rome.send("POST", "/setups/return", server.consent(url));
    expect(await rome.ended(again.cid)).toMatchObject({ status: "done" });
    expect(await call(rome, id, "Docs")).toMatchObject({
      content: [{ type: "text", text: "search ran" }],
    });
  } finally {
    await server.close();
  }
});

it("names the account as the service when the offered account is left as it is", async () => {
  const w = world({
    signIn: () =>
      Effect.succeed({
        credential: { material: {}, expiresAt: "never" as const },
        tools: [],
        reportedName: "Docs MCP",
        onPage: true,
      }),
    serviceOf: remoteMcp,
  });
  const rome = await w.start();
  const { cid } = (await rome.add(DOCS)).body;
  await rome.ended(cid);
  await rome.input(cid, { name: "公司文档", account: "Docs MCP" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  expect(rome.connectors.list()).toMatchObject([{ account: "公司文档" }]);
});
