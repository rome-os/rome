// Services added by their address, through the routes a page calls. The ledger,
// the registry, the setups and the connection layer run for real. The access to
// the service is a fake, except where a test names a stand-in MCP server.

import { resetFeatureGates, setGateOverride } from "@rome-os/libs/feature-flags";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { eq, sql } from "drizzle-orm";
import { Deferred, Effect } from "effect";
import { Hono } from "hono";
import { NO_EVENTS } from "../../test/no-events.js";
import type { ApiDeps } from "../deps.js";
import { connectionsRoutes } from "./connections.js";
import { setupsRoutes } from "./setups.js";
import { isMissingTool } from "../../apps/actions/types.js";
import { addedServiceAccounts, addedServices, connections } from "../../db/schema/system.js";
import { createTestDb } from "../../test/db.js";
import { REMOTE_MCP_GATE } from "../kinds-on-trial.js";
import { type AddedServiceAccess, RomeAddedServices } from "../../connections/added-services.js";
import { ConnectionActions } from "../../connections/connection-actions.js";
import { RomeConnections } from "../../connections/connection-layer/connections.js";
import { CredentialRejected } from "../../connections/errors.js";
import {
  followNothing,
  NoAnswer,
  type ServiceTool,
  type ToolResult,
} from "../../connections/service-adapter.js";
import { remoteMcp } from "../../connections/mcp/adapter.js";
import { signIn } from "../../connections/mcp/sign-in.js";
import { standInMcpServer } from "../../connections/mcp/stand-in-server.js";
import { oauthDescriptor } from "../../connections/oauth/test-descriptor.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { SetupManager } from "../../connections/setup/manager.js";
import { heldConnections } from "../../connections/held-connections.js";

const DOCS = "https://mcp.example.com/docs?key=s3cret";
const WIKI = "https://mcp.example.com/wiki?key=s3cret";

let test: ReturnType<typeof createTestDb>;
beforeEach(() => setGateOverride(REMOTE_MCP_GATE, true));
let running: RomeAddedServices[] = [];
afterEach(async () => {
  rs.useRealTimers();
  await Promise.all(running.map((each) => each.stop()));
  running = [];
  resetFeatureGates();
  test.close();
});

function world(real?: AddedServiceAccess) {
  test = createTestDb();
  const { db } = test;
  let toolName = "search";
  const called: string[] = [];
  const has = (name: string): ServiceTool => ({
    name,
    inputSchema: { type: "object" },
    rome: { timeoutMs: 5 },
  });
  const service = {
    reads: 0,
    list: (_key: string): Effect.Effect<readonly ServiceTool[], CredentialRejected | NoAnswer> =>
      Effect.sync(() => [has(toolName)]),
    result: { content: [{ type: "text", text: "ok" }] } as ToolResult,
  };
  const answers: string[] = [];
  const access: AddedServiceAccess = real ?? {
    signIn: (_address, interact) =>
      Effect.gen(function* () {
        const { key } = yield* interact.prompt({
          fields: [{ name: "key", label: "Key", secret: true }],
        });
        if (key === "wrong") return yield* Effect.fail(new Error("The service refused the key."));
        return {
          credential: { material: { key }, expiresAt: "never" as const },
          ...(key === "none" ? { open: true } : {}),
        };
      }),
    adapterOf: (its) => ({
      ...its,
      renewAccess: () => Effect.fail(new CredentialRejected({})),
      events: () => [],
      createClient: ({ address, credential }) => ({
        callTool: (name) =>
          Effect.sync(() => {
            called.push(`${name} ${address} ${credential.material.key}`);
            return service.result;
          }),
        listTools: () =>
          Effect.suspend(() => {
            service.reads++;
            return service.list(credential.material.key as string);
          }),
        followEvents: followNothing,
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
    running.push(added);
    added.registerAll();
    await registry.load();
    added.start();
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
    const add = (address: string, name = "Added") =>
      send("POST", "/connections/added", { address, name });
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
      const { cid } = (await add(address, name)).body;
      await input(cid, { key: "k1" });
      return ended(cid);
    };
    /** Signs in to one more account of the service `id`, and gives it a name. */
    const addAccount = async (id: string, key: string, account: string) => {
      const { cid } = (await send("POST", `/connections/${id}/start`)).body;
      await input(cid, { key });
      await input(cid, { account });
      return { cid, state: await ended(cid) };
    };
    const connections = new RomeConnections({
      events: NO_EVENTS,
      held: heldConnections(registry),
      claimApproval: async () => false,
      toolsDoubted: (id) => added.refreshTools(id),
      offersCard: () => false,
    });
    const actions = new ConnectionActions(connections);
    const listed = async () => {
      const { kinds, connections } = (await send("GET", "/connections")).body;
      return [...kinds, ...connections]
        .map((each) => each.kind ?? each.connectionKind)
        .filter((kind) => kind !== "notion");
    };
    const kinds = () => registry.registeredKinds().filter((kind) => kind !== "notion");
    return {
      registry,
      connections,
      actions,
      stop: () => added.stop(),
      send,
      add,
      input,
      ended,
      connect,
      addAccount,
      listed,
      kinds,
    };
  }
  const rows = () =>
    db
      .select({
        id: addedServices.id,
        name: addedServices.name,
        address: addedServiceAccounts.address,
      })
      .from(addedServices)
      .innerJoin(connections, eq(connections.connectionKind, addedServices.id))
      .innerJoin(addedServiceAccounts, eq(addedServiceAccounts.connectionId, connections.id))
      .all();
  return {
    db,
    start,
    rows,
    called,
    answers,
    service,
    has,
    changeTool: (name: string) => {
      toolName = name;
    },
  };
}

type Rome = Awaited<ReturnType<ReturnType<typeof world>["start"]>>;
const call = ({ connections }: Rome, service: string, account: string, tool = "search") =>
  Effect.runPromise(connections.callTool({ service, account, tool, args: {} }));

it("connects two services on one host, and has both after a restart", async () => {
  const w = world();
  let rome = await w.start();
  expect(await rome.connect(DOCS, "公司文档")).toMatchObject({ status: "done" });
  expect(await rome.connect(WIKI, "Wiki")).toMatchObject({ status: "done" });

  for (const again of [false, true]) {
    if (again) rome = await w.start();
    const idOf = (name: string) =>
      rome.connections.services().find(({ label }) => label === name)!.id;
    const [docs, wiki] = [idOf("公司文档"), idOf("Wiki")];
    expect(docs).toMatch(/^mcp\.example\.com_[0-9a-z]{6}$/);
    expect(wiki).toMatch(/^mcp\.example\.com_[0-9a-z]{6}$/);
    expect(wiki).not.toBe(docs);
    expect(rome.connections.list()).toEqual([
      { service: docs, account: "公司文档", state: "working" },
      { service: wiki, account: "Wiki", state: "working" },
    ]);
    expect(rome.connections.tools()).toMatchObject([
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
  expect(rome.connections.services()).toMatchObject([{ id: "notion" }]);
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

it("keeps a try running when one before it at the same address is cancelled", async () => {
  const w = world();
  const rome = await w.start();
  const first = (await rome.add(DOCS)).body;
  const cancelling = rome.send("POST", `/setups/${first.cid}/cancel`);
  const second = (await rome.add(DOCS, "Docs")).body;
  await cancelling;
  expect(second.cid).not.toBe(first.cid);
  await rome.input(second.cid, { key: "k1" });
  expect(await rome.ended(second.cid)).toMatchObject({ status: "done" });
  expect(rome.connections.list()).toMatchObject([{ account: "Docs", state: "working" }]);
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
  w.db.update(addedServiceAccounts).set({ address: WIKI }).run();
  rome = await w.start();
  await rome.connect(DOCS, "More docs");
  const [, other] = w.rows();
  expect(other.id).toMatch(/^mcp\.example\.com_[0-9a-z]{6}$/);
  expect(other.id).not.toBe(id);
});

it.each([
  "",
  "docs",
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
  "mcp.example.com/mcp",
  "mcp.example.com:8443/mcp",
])("takes %s without its https://", async (address) => {
  const rome = await world().start();
  expect((await rome.add(address)).status).toBe(200);
});

it.each([
  "http://localhost:8080/mcp",
  "http://127.0.0.1/mcp",
  "http://[::1]/mcp",
])("connects to this computer at %s", async (address) => {
  const rome = await world().start();
  expect((await rome.add(address)).status).toBe(200);
});

it("refuses a name that is none or that another service has, before it reaches the service", async () => {
  const rome = await world().start();
  await rome.connect(WIKI, "Wiki");
  for (const name of ["", "  ", "x".repeat(41), "a\nb", "a\u200bb", "wIKI", "notion"]) {
    const { status, body } = await rome.add(DOCS, name);
    expect([name, status, typeof body.error]).toEqual([name, 400, "string"]);
  }
  expect(rome.kinds()).toHaveLength(1);
  expect(await rome.connect(DOCS, ` ${"文".repeat(40)} `)).toMatchObject({ status: "done" });
  expect(rome.connections.list()).toMatchObject([{}, { account: "文".repeat(40) }]);
});

it("connects under the name given last, unless another service took it meanwhile", async () => {
  const rome = await world().start();
  const first = (await rome.add(DOCS, "Dosc")).body;
  const again = (await rome.add(DOCS, "Docs")).body;
  expect(again).toMatchObject({ cid: first.cid, reattached: true });
  await rome.connect(WIKI, "docs");
  await rome.input(first.cid, { key: "k1" });
  expect(await rome.ended(first.cid)).toMatchObject({
    status: "failed",
    reason: "Another service is already named Docs. Choose another name.",
  });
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

it("shows, moves and removes a service whose host has no dot", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect("https://nas/mcp", "Home");
  const [{ id }] = w.rows();
  const [connection] = rome.registry.all();
  const { kinds } = (await rome.send("GET", "/connections")).body;
  expect(kinds).toMatchObject([{ kind: id, name: "Home", host: "nas" }]);

  const moved = "https://nas2/mcp";
  const start = `/connections/${connection.id}/start`;
  const { cid } = (await rome.send("POST", start, { address: moved })).body;
  await rome.input(cid, { key: "k2" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  expect(w.rows()).toMatchObject([{ id, address: moved }]);

  await rome.send("DELETE", `/connections/${connection.id}`);
  await expect.poll(rome.kinds).toEqual([]);
  expect(w.rows()).toEqual([]);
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
  const taken =
    "This URL is already connected as Wiki. Open Wiki in the list to change or reconnect it.";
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
  expect(kinds).toMatchObject([{ name: "Docs", host: "mcp.example.com" }]);
  await rome.send("GET", `/connections/${rome.registry.all()[0].id}`);
  await rome.add(DOCS);
  expect(w.answers.join("\n")).not.toContain("s3cret");
});

it("saves nothing of a sign-in when the service does not say what it can do", async () => {
  const w = world();
  const rome = await w.start();
  const { list } = w.service;
  w.service.list = () => Effect.fail(new NoAnswer({}));
  expect(await rome.connect(DOCS, "Docs")).toMatchObject({
    status: "failed",
    reason: expect.stringMatching(/^mcp\.example\.com let Rome sign in, but/),
  });
  expect([rome.registry.all(), w.rows()]).toEqual([[], []]);
  expect(w.answers.join("\n")).not.toContain("s3cret");

  w.service.list = list;
  await rome.connect(DOCS, "Docs");
  w.service.list = () => Effect.fail(new NoAnswer({}));
  const start = `/connections/${rome.registry.all()[0].id}/start`;
  const { cid } = (await rome.send("POST", start)).body;
  await rome.input(cid, { key: "k2" });
  expect(await rome.ended(cid)).toMatchObject({ status: "failed" });
  await call(rome, w.rows()[0].id, "Docs");
  expect(w.called).toEqual([`search ${DOCS} k1`]);
});

it("offers to add one only where its feature gate is on, and keeps those there are", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const offered = async () => (await rome.send("GET", "/connections")).body.addByUrl;
  expect(await offered()).toEqual({ start: "/api/connections/added" });

  setGateOverride(REMOTE_MCP_GATE, false);
  expect(await offered()).toBeUndefined();
  expect((await rome.add(WIKI)).status).toBe(404);
  const connection = rome.registry.all()[0].id;
  const { cid } = (await rome.send("POST", `/connections/${connection}/start`)).body;
  await rome.input(cid, { key: "k2" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  await call(rome, w.rows()[0].id, "Docs");
  expect(w.called).toEqual([`search ${DOCS} k2`]);
});

it("asks nothing after a sign-in on the server's page, and keeps the account at a reconnect", async () => {
  const server = await standInMcpServer({ signIn: "page" });
  try {
    const w = world({
      signIn: (address, interact, ctx) =>
        signIn({ address, returnTo: "http://localhost:3000/callback" }, interact, ctx),
      adapterOf: remoteMcp,
    });
    const rome = await w.start();
    const signInOnPage = async (setup: string) => {
      const { status, url } = await rome.ended(setup);
      expect(status).toBe("awaiting-redirect");
      const back = await rome.send("POST", "/setups/return", server.consent(url));
      expect(back.body).toMatchObject({ matched: true, accepted: true });
      return rome.ended(setup);
    };
    const { cid } = (await rome.add(server.address, "Docs")).body;
    expect(await signInOnPage(cid)).toMatchObject({ status: "done" });
    const [{ id }] = w.rows();
    const accounts = [{ service: id, account: "Docs", state: "working" }];
    expect(rome.connections.list()).toEqual(accounts);
    expect(await call(rome, id, "Docs")).toMatchObject({
      content: [{ type: "text", text: "search ran" }],
    });

    const connection = rome.registry.all()[0].id;
    const again = (await rome.send("POST", `/connections/${connection}/start`)).body;
    expect(await signInOnPage(again.cid)).toMatchObject({ status: "done" });
    expect(rome.connections.list()).toEqual(accounts);
    expect(w.rows()).toMatchObject([{ id, name: "Docs" }]);
  } finally {
    await server.close();
  }
});

const MINUTE = 60_000;

/** Rome started again with `DOCS` connected, on a clock the test moves. */
async function restarted() {
  const w = world();
  const first = await w.start();
  await first.connect(DOCS, "Docs");
  await first.stop();
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const [{ id }] = w.rows();
  w.service.reads = 0;
  const rome = await w.start();
  await rs.advanceTimersByTimeAsync(0);
  const names = () => rome.connections.tools().map(({ name }) => name);
  const pass = (minutes: number) => rs.advanceTimersByTimeAsync(minutes * MINUTE);
  const fails = (tool: string) => call(rome, id, "Docs", tool).catch(() => {});
  return { w, rome, id, names, pass, fails };
}

it("keeps two accounts of a service apart, each with its own key and tools", async () => {
  const w = world();
  let rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const [{ id }] = w.rows();
  w.changeTool("find");
  expect((await rome.addAccount(id, "k2", " yu@home.com ")).state).toMatchObject({
    status: "done",
  });
  const named = (name: string): ServiceTool => ({ name, inputSchema: { type: "object" } });
  w.service.list = (key) => Effect.succeed([named(key === "k1" ? "search" : "find")]);
  for (const again of [false, true]) {
    if (again) {
      w.service.reads = 0;
      rome = await w.start();
      await expect.poll(() => w.service.reads).toBe(2);
    }
    expect(rome.connections.list()).toEqual([
      { service: id, account: "Docs", state: "working" },
      { service: id, account: "yu@home.com", state: "working" },
    ]);
    expect(rome.connections.tools()).toMatchObject([
      { name: "search", accounts: [{ account: "Docs" }] },
      { name: "find", accounts: [{ account: "yu@home.com" }] },
    ]);
    w.called.length = 0;
    await call(rome, id, "Docs");
    await call(rome, id, "yu@home.com", "find");
    expect(w.called).toEqual([`search ${DOCS} k1`, `find ${DOCS} k2`]);
  }

  const [first, second] = rome.registry.all().map((each) => each.id);
  await rome.send("DELETE", `/connections/${first}`);
  await call(rome, id, "yu@home.com", "find");
  expect(w.rows()).toMatchObject([{ id, name: "Docs" }]);
  await rome.send("DELETE", `/connections/${second}`);
  expect([w.rows(), rome.kinds()]).toEqual([[], []]);
});

it("asks for a name until it is one that no account of the service has", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const [{ id }] = w.rows();
  const { cid, state } = await rome.addAccount(id, "k2", "dOCS");
  expect(state).toMatchObject({ status: "awaiting-input", form: { id: "added_service_account" } });
  expect(state.error).toContain("already named dOCS");
  for (const account of ["", "x".repeat(81), "a\nb"]) {
    await rome.input(cid, { account });
    expect(await rome.ended(cid)).toMatchObject({ error: expect.any(String) });
  }
  expect(rome.connections.list()).toHaveLength(1);
  await rome.input(cid, { account: "Home" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  expect(rome.connections.list()).toMatchObject([{ account: "Docs" }, { account: "Home" }]);
});

it("changes one account at a reconnect, also when that moves it to a new address", async () => {
  const MOVED = "https://wiki.example.org/mcp?key=s3cret";
  const w = world();
  let rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const [{ id }] = w.rows();
  await rome.addAccount(id, "k2", "Home");
  const [, home] = rome.registry.all().map((each) => each.id);
  const { cid } = (await rome.send("POST", `/connections/${home}/start`, { address: MOVED })).body;
  await rome.input(cid, { key: "k3" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  for (const again of [false, true]) {
    if (again) rome = await w.start();
    w.called.length = 0;
    await call(rome, id, "Docs");
    await call(rome, id, "Home");
    expect(w.called).toEqual([`search ${DOCS} k1`, `search ${MOVED} k3`]);
  }
  for (const address of [DOCS, MOVED]) expect((await rome.add(address, "More")).status).toBe(409);
  const [listed] = (await rome.send("GET", "/connections")).body.kinds;
  expect(listed.host).toBe("mcp.example.com");
  const hosts = listed.accounts.map((each: { name: string; host: string }) => [
    each.name,
    each.host,
  ]);
  expect(Object.fromEntries(hosts)).toEqual({ Docs: "mcp.example.com", Home: "wiki.example.org" });

  // What Rome kept of the moved account goes with it.
  await rome.send(
    "DELETE",
    `/connections/${rome.registry.all().find((each) => each.id === home)!.id}`,
  );
  expect(w.rows()).toMatchObject([{ address: DOCS }]);
  await rome.addAccount(id, "k4", "Home");
  expect(w.rows()).toMatchObject([{ address: DOCS }, { address: DOCS }]);
});

it("offers another account only where the service has accounts and adding by URL is on", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const [{ id }] = w.rows();
  const offered = async () =>
    (await rome.send("GET", "/connections")).body.kinds.find(
      (each: { kind: string }) => each.kind === id,
    ).connect;
  const start = { start: `/api/connections/${id}/start` };
  expect(await offered()).toEqual(start);
  // The next account signs in where the first is, whatever the second moved to.
  await rome.addAccount(id, "k2", "Home");
  const [, home] = rome.registry.all();
  const { cid } = (await rome.send("POST", `/connections/${home.id}/start`, { address: WIKI }))
    .body;
  await rome.input(cid, { key: "none" });
  expect(await rome.ended(cid)).toMatchObject({ status: "done" });
  expect(await offered()).toEqual(start);
  await rome.addAccount(id, "k3", "Work");
  expect(
    w
      .rows()
      .map(({ address }) => address)
      .sort(),
  ).toEqual([DOCS, DOCS, WIKI].sort());
  setGateOverride(REMOTE_MCP_GATE, false);
  expect(await offered()).toBeNull();
  expect((await rome.send("POST", `/connections/${id}/start`)).status).toBe(404);
});

it("offers no other account at a service that works without a sign-in", async () => {
  const server = await standInMcpServer({});
  try {
    const w = world({
      signIn: (address, interact, ctx) =>
        signIn({ address, returnTo: "http://localhost:3000/callback" }, interact, ctx),
      adapterOf: remoteMcp,
    });
    const rome = await w.start();
    expect(await rome.ended((await rome.add(server.address, "Docs")).body.cid)).toMatchObject({
      status: "done",
    });
    const { kinds } = (await rome.send("GET", "/connections")).body;
    expect(kinds).toMatchObject([{ kind: w.rows()[0].id, connect: null }]);
  } finally {
    await server.close();
  }
});

it("reads the tools at the start and then every hour", async () => {
  const { w, names, pass } = await restarted();
  expect(w.service.reads).toBe(1);
  w.changeTool("find");
  await pass(59);
  expect(names()).toEqual(["search"]);
  await pass(1);
  expect(names()).toEqual(["find"]);
  await pass(60);
  expect(w.service.reads).toBe(3);
});

it.each([
  ["names a tool Rome does not list", "find", undefined],
  ["ends with an error", "search", { content: [], isError: true }],
])("reads the tools again after a call that %s, once a minute at most", async (_, tool, result) => {
  const { w, names, pass, fails } = await restarted();
  if (result) w.service.result = result;
  w.changeTool("find");
  await fails(tool);
  await fails(tool);
  await pass(0.9);
  expect(w.service.reads).toBe(1);
  await pass(0.1);
  expect([w.service.reads, names()]).toEqual([2, ["find"]]);
  await pass(5);
  expect(w.service.reads).toBe(2);
  await fails("gone");
  await pass(0);
  expect(w.service.reads).toBe(3);
});

it("does not read the tools again after a call that worked", async () => {
  const { w, id, rome, pass } = await restarted();
  await call(rome, id, "Docs");
  await pass(5);
  expect(w.service.reads).toBe(1);
});

it("keeps the tools it has when a read fails, and tries once more a minute later", async () => {
  const { w, names, pass } = await restarted();
  const { list } = w.service;
  w.changeTool("find");
  w.service.list = () => Effect.fail(new NoAnswer({}));
  await pass(60);
  expect([w.service.reads, names()]).toEqual([2, ["search"]]);
  w.service.list = list;
  await pass(1);
  expect([w.service.reads, names()]).toEqual([3, ["find"]]);
});

it("goes on reading after an answer that is no list of tools", async () => {
  const { w, names, pass } = await restarted();
  const { list } = w.service;
  w.changeTool("find");
  w.service.list = () => Effect.succeed([{ name: 7 }] as never);
  await pass(61);
  expect(names()).toEqual(["search"]);
  w.service.list = list;
  await pass(60);
  expect(names()).toEqual(["find"]);
});

it("breaks the connection when a read is refused, and keeps its tools", async () => {
  const { w, rome, names, pass } = await restarted();
  w.service.list = () => Effect.fail(new CredentialRejected({}));
  await pass(60);
  expect(rome.connections.list()).toMatchObject([{ state: "needs_reconnect" }]);
  expect(names()).toEqual(["search"]);
  await pass(180);
  expect(w.service.reads).toBe(2);
});

it("keeps the tools of a reconnect that came during a read", async () => {
  const w = world();
  const rome = await w.start();
  await rome.connect(DOCS, "Docs");
  const late = Deferred.makeUnsafe<readonly ServiceTool[]>();
  const { list } = w.service;
  w.service.reads = 0;
  w.service.list = () => Deferred.await(late);
  const again = await w.start();
  await expect.poll(() => w.service.reads).toBe(1);
  w.service.list = list;
  w.changeTool("find");
  const { cid } = (await again.send("POST", `/connections/${again.registry.all()[0].id}/start`))
    .body;
  await again.input(cid, { key: "k2" });
  expect(await again.ended(cid)).toMatchObject({ status: "done" });
  await Effect.runPromise(Deferred.succeed(late, [w.has("search")]));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(again.connections.tools()).toMatchObject([{ name: "find" }]);
});

it("reads nothing once the service is removed, and says that it is no longer connected", async () => {
  const { w, rome, id, pass } = await restarted();
  const action = () => rome.actions.get(`${id}:search`);
  expect(action()!.inputSchema).toBeDefined();
  await rome.registry.disconnect(rome.registry.all()[0].id);
  await pass(120);
  expect(w.service.reads).toBe(1);
  expect(await action()!.execute({})).toEqual({
    status: "error",
    error: expect.stringMatching(
      /mcp\.example\.com is not connected.*no longer connected.*first added with/,
    ),
  });
  expect(rome.actions.list()).toEqual([]);
});

it("says that a connected service has no such tool", async () => {
  const { rome, id } = await restarted();
  expect(await rome.actions.get(`${id}:gone`)!.execute({})).toEqual({
    status: "error",
    error: 'Docs has no tool "gone".',
  });
  expect(rome.actions.get("notion:gone")).toBeDefined();
  expect(isMissingTool(rome.actions.get("notion:gone")!)).toBe(false);
  for (const service of ["localhost", "127.0.0.1", "1", "mcp.example.com"])
    expect(isMissingTool(rome.actions.get(`${service}_3f9a2c:gone`)!)).toBe(true);
  expect(rome.actions.get("google_sheets:append")).toBeUndefined();
});

it("asks about a sign-in again while the service works, and signs in once it refused calls", async () => {
  const server = await standInMcpServer({ signIn: "optional" });
  server.callsNeedSignIn = true;
  try {
    const w = world({
      signIn: (address, interact, ctx) =>
        signIn({ address, returnTo: "http://localhost:3000/callback" }, interact, ctx),
      adapterOf: remoteMcp,
    });
    const rome = await w.start();
    const { cid } = (await rome.add(server.address, "Docs")).body;
    expect((await rome.ended(cid)).form.fields).toMatchObject([{ name: "sign_in" }]);
    await rome.input(cid, { sign_in: "no" });
    expect(await rome.ended(cid)).toMatchObject({ status: "done" });
    const [{ id }] = w.rows();
    const start = `/connections/${rome.registry.all()[0].id}/start`;

    // While the connection works, a new address asks as the first connect did.
    const moved = `${server.address}?moved`;
    const move = (await rome.send("POST", start, { address: moved })).body;
    expect((await rome.ended(move.cid)).form.fields).toMatchObject([{ name: "sign_in" }]);
    await rome.input(move.cid, { sign_in: "no" });
    expect(await rome.ended(move.cid)).toMatchObject({ status: "done" });
    expect(w.rows()).toMatchObject([{ id, address: moved }]);

    await expect(call(rome, id, "Docs")).rejects.toThrow("refused its sign-in");
    await expect.poll(() => rome.connections.list()).toMatchObject([{ state: "needs_reconnect" }]);

    // The server at another address has refused nothing yet.
    const other = (await rome.send("POST", start, { address: server.address })).body;
    expect((await rome.ended(other.cid)).form.fields).toMatchObject([{ name: "sign_in" }]);

    const again = (await rome.send("POST", start)).body;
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

it("says what the tools of a service do", async () => {
  const w = world();
  w.service.list = () =>
    Effect.succeed([
      {
        name: "search",
        description: "Search the docs (e.g. by title). Returns ids.",
        inputSchema: {},
      },
      { name: "list_openIssues", inputSchema: {} },
      { name: "x", title: "Archive", description: `${"long ".repeat(30)}.`, inputSchema: {} },
      ...["share", "long".repeat(20), "Send me all mail", "delete"].map((name) => ({
        name,
        inputSchema: {},
      })),
    ]);
  const rome = await w.start();
  expect(await rome.connect(DOCS, "Docs")).toMatchObject({ status: "done" });
  const { kinds } = (await rome.send("GET", "/connections")).body;
  const { kind, about } = kinds.find((each: { host?: string }) => each.host);
  expect(about.lines).toEqual([
    "Search the docs (e.g. by title)",
    "List open Issues",
    "Archive",
    "Share",
    `L${"long".repeat(20).slice(1)}`,
    "Send me all mail",
    "Delete",
  ]);
  // Agents read a few names, none that is a sentence or a long text.
  expect(rome.registry.getDescriptor(kind)?.agentSummary).toBe(
    "A service the guardian added. Tools across its accounts: search, list_openIssues, x, share, delete, 2 more.",
  );
});
