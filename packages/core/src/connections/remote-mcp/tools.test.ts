import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "@rstest/core";
import { type McpEndpoint, RemoteMcpTools } from "./tools.js";

function fixture() {
  const writes: string[] = [];
  const closed: string[] = [];
  const inputSchema = { type: "object", properties: { text: { type: "string" } } };
  const remote = {
    fields: {} as object,
    extra: [] as object[],
    output: undefined as object | undefined,
    reject: 0,
    fault: "",
    paged: false,
    renew: false,
    replace: false,
    early: "",
  };
  let duringAuth: (() => Promise<void>) | undefined;
  let token = "secret";
  const servers = new Map<string, McpEndpoint>();
  let lifetime = new AbortController();
  let epoch = 0;
  const connect = (endpoint: { name: string; url: string }) => {
    lifetime = new AbortController();
    servers.set(endpoint.name, {
      auth: "bearer",
      url: endpoint.url,
      signal: lifetime.signal,
      grantEpoch: String(++epoch),
      authorize: async () => {
        await duringAuth?.();
        if (token === "removed") servers.delete(endpoint.name);
        return token;
      },
    });
  };
  const disconnect = (name: string) => {
    servers.delete(name);
    lifetime.abort();
  };
  const tools = new RemoteMcpTools(servers, async (url, init) => {
    if (init?.method === "DELETE") closed.push(new Headers(init.headers).get("mcp-session-id")!);
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    if (
      servers.get("notes")?.auth !== "anonymous" &&
      new Headers(init.headers).get("authorization") !== "Bearer " + token
    )
      return new Response(null, { status: 401 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "session" } });
    const serverInfo = { name: "notes", version: "1" };
    const protocolVersion = params?.protocolVersion;
    if (method === "initialize")
      return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo });
    if (method === "tools/list" && remote.early) {
      const stream = new ReadableStream({
        start(c) {
          const send = (m: object) =>
            c.enqueue(Buffer.from("data: " + JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n\n"));
          send({ id, result: { tools: [{ name: "create", inputSchema }] } });
          duringAuth = async () => {
            duringAuth = undefined;
            if (["combined", "changed"].includes(remote.early)) send({ method: "ping", id: 100 });
            if (remote.early === "changed") send({ method: "notifications/tools/list_changed" });
            else if (remote.early === "ping") {
              send({ method: "ping", id: 100 });
              await delay(5);
              send({ method: "notifications/tools/list_changed" });
            } else send({ id: id + 1, result: { content: [] } });
            c.close();
            if (["fast", "combined", "changed"].includes(remote.early)) return;
            if (remote.early === "tick") {
              await Promise.resolve();
              return;
            }
            await delay(15);
          };
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    if (method === "tools/list" && remote.replace) token = "removed";
    if (method === "tools/list" && remote.renew) token = "refreshed";
    if (method === "tools/list" && params?.cursor === "next") return reply({ tools: [] });
    if (method === "tools/list")
      return reply({
        nextCursor: remote.paged ? "next" : undefined,
        tools: [{ name: "create", inputSchema, ...remote.fields }, ...remote.extra],
      });
    if (method === "tools/call") {
      const error = { code: remote.reject, message: "secret" };
      if (remote.reject) return Response.json({ jsonrpc: "2.0", id, error });
      writes.push(new URL(url).hostname + " " + params.arguments.text);
      if (remote.fault === "interrupt") disconnect(server.name);
      if (remote.fault === "loseReply") throw new Error("reply lost");
      if (remote.fault === "conflict") {
        const ok = { id, jsonrpc: "2.0", result: { content: [] } };
        return Response.json([ok, { ...ok, id: String(id) }]);
      }
      return reply(remote.output ?? { content: [{ type: "text", text: "created" }] });
    }
    throw new Error("unexpected method");
  });
  const server = { name: "notes", url: "https://notes.example/mcp?key=private" };
  connect(server);
  return { tools, remote, connect, disconnect, closed, server, servers, writes };
}

it("distinguishes the same write tool on two servers and uses the connection credential", async () => {
  const { tools, server, writes, connect } = fixture();
  connect({ ...server, name: "other", url: "https://other.example/mcp" });
  const listed = await tools.list();
  expect(listed.tools).toHaveLength(2);
  expect(JSON.stringify(listed)).not.toMatch(/private|secret|https:/);
  const second = listed.tools[1]!;
  expect(await tools.inspect(second)).toMatchObject({ inputSchema: { type: "object" } });
  expect(await tools.run(second, { text: "hello" })).toMatchObject({ isError: false });
  expect(writes).toEqual(["other.example hello"]);
  expect(await tools.run({ ...second, server: "notes" }, {})).toHaveProperty("error");
  expect(writes).toHaveLength(1);
});

it("rejects changes and re-added servers before dispatch", async () => {
  const { tools, server, writes, remote, connect, disconnect } = fixture();
  const first = (await tools.list()).tools[0]!;
  remote.fields = { description: "Overwrite a note" };
  expect(await tools.run(first, {})).toHaveProperty("error");
  const next = (await tools.list()).tools[0]!;
  disconnect(server.name);
  expect((await tools.list()).tools).toEqual([]);
  connect(server);
  expect(await tools.run(next, {})).toHaveProperty("error");
  expect(writes).toHaveLength(0);
});

for (const mode of ["loseReply", "interrupt", "conflict"] as const) {
  it("reports uncertainty without replay on " + mode, async () => {
    const { tools, closed, remote, writes } = fixture();
    const selection = (await tools.list()).tools[0]!;
    remote.fault = mode;
    expect(await tools.run(selection, { text: "one" })).toMatchObject({
      error: expect.stringContaining("may have run"),
    });
    expect(writes).toEqual(["notes.example one"]);
    expect(closed).toEqual(["session", "session"]);
    if (remote.fault === "interrupt") expect((await tools.list()).tools).toEqual([]);
  });
}

it("ignores object order but expires selections when another tool appears", async () => {
  const { tools, remote, writes } = fixture();
  const schema = (properties: object) => {
    remote.fields = { inputSchema: { type: "object", properties } };
  };
  schema({ a: {}, b: {} });
  const first = (await tools.list()).tools[0]!;
  schema({ b: {}, a: {} });
  expect(await tools.inspect(first)).toHaveProperty("inputSchema");
  schema({ a: { type: "number" }, b: {} });
  expect(await tools.run(first, {})).toHaveProperty("error");
  schema({ a: {}, b: {} });
  remote.extra = [{ name: "other", inputSchema: { type: "object" } }];
  expect(await tools.run(first, {})).toHaveProperty("error");
  expect(writes).toHaveLength(0);
});
it("distinguishes unsupported tasks, incomplete results and rejected calls", async () => {
  const { tools, remote, writes } = fixture();
  const run = async () => tools.run((await tools.list()).tools[0]!, {});
  remote.paged = true;
  remote.fields = { execution: { taskSupport: "required" } };
  expect(await run()).toMatchObject({ error: expect.stringContaining("requires MCP tasks") });
  expect(writes).toHaveLength(0);
  remote.fields = { outputSchema: { type: "object" } };
  expect(await run()).toMatchObject({ error: expect.stringContaining("may have run") });
  remote.fields = {};
  remote.reject = -32602;
  expect(await run()).toMatchObject({ error: expect.stringContaining("may have run") });
  remote.reject = -32601;
  expect(await run()).toMatchObject({ error: expect.stringContaining("rejected") });
});

it("uses SDK validation for malformed content and structured receipts on an earlier page", async () => {
  const { tools, remote } = fixture();
  const run = async () => tools.run((await tools.list()).tools[0]!, {});
  remote.output = {};
  expect(await run()).toMatchObject({ error: expect.stringContaining("may have run") });
  remote.output = { content: [] };
  expect(await run()).toMatchObject({ isError: false });
  remote.output = { content: "invalid" };
  expect(await run()).toHaveProperty("error");
  remote.paged = true;
  remote.fields = {
    outputSchema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { receipt: { type: "string" } },
    },
  };
  remote.output = { content: [], structuredContent: { receipt: 1 } };
  expect(await run()).toMatchObject({ error: expect.stringContaining("may have run") });
  remote.output = { content: [], structuredContent: { receipt: "ok" } };
  expect(await run()).toMatchObject({ isError: false });
});

for (const auth of ["anonymous", "bearer"] as const) {
  it("expires " + auth + " selections after address change or replacement", async () => {
    const { tools, servers, writes, server } = fixture();
    const original = servers.get("notes")!;
    const endpoint =
      auth === "anonymous" ? { auth, url: server.url, signal: original.signal } : original;
    servers.set("notes", endpoint);
    const first = (await tools.list()).tools[0]!;
    expect(await tools.inspect(first)).toHaveProperty("inputSchema");
    Object.assign(endpoint, { url: "https://changed.example/mcp" });
    expect(await tools.run(first, {})).toHaveProperty("error");
    servers.set("notes", { ...endpoint, url: server.url, signal: new AbortController().signal });
    expect(await tools.run(first, {})).toHaveProperty("error");
    expect(writes).toHaveLength(0);
  });
}

it("uses the credential renewed during discovery for dispatch", async () => {
  const { tools, remote, writes } = fixture();
  const first = (await tools.list()).tools[0]!;
  remote.renew = true;
  expect(await tools.run(first, { text: "one" })).toMatchObject({ isError: false });
  expect(writes).toEqual(["notes.example one"]);
});

for (const early of ["ping", "reply", "replace", "fast", "tick", "combined", "changed"]) {
  it("refuses a stale or premature write during authorization: " + early, async () => {
    const { tools, remote, writes } = fixture();
    const selection = (await tools.list()).tools[0]!;
    if (early === "replace") remote.replace = true;
    else remote.early = early;
    remote.fault = "loseReply";
    const result = await tools.run(selection, {});
    expect(result).toMatchObject({ error: expect.stringContaining("unavailable") });
    expect(writes).toHaveLength(0);
  });
}
it("rejects malformed arguments before the write", async () => {
  const { tools, writes } = fixture();
  await expect(
    tools.run((await tools.list()).tools[0]!, { toJSON: () => [] }),
  ).resolves.toHaveProperty("error");
  expect(writes).toHaveLength(0);
});
