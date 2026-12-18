import { expect, it } from "@rstest/core";
import { RemoteMcpTools } from "./tools.js";

function fixture() {
  const writes: string[] = [];
  const closed: string[] = [];
  let duringCall = () => {};
  let description = "Create a note";
  let loseReply = false;
  const tools = new RemoteMcpTools(async (url, init) => {
    if (init?.method === "DELETE") closed.push(new Headers(init.headers).get("mcp-session-id")!);
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    if (new Headers(init.headers).get("authorization") !== "Bearer secret")
      return new Response(null, { status: 401 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": "session" } });
    if (method === "initialize")
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "notes", version: "1" },
      });
    if (method === "tools/list")
      return reply({
        tools: [
          {
            name: "create",
            description,
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
          },
        ],
      });
    if (method === "tools/call") {
      writes.push(new URL(url).hostname + " " + params.arguments.text);
      duringCall();
      if (loseReply) throw new Error("reply lost");
      return reply({ content: [{ type: "text", text: "created" }] });
    }
    throw new Error("unexpected method");
  });
  const server = { name: "notes", url: "https://notes.example/mcp?key=private", bearer: "secret" };
  tools.connect(server);
  return {
    tools,
    closed,
    interrupt: () => {
      duringCall = () => tools.disconnect(server.name);
    },
    server,
    writes,
    change: () => {
      description = "Overwrite a note";
    },
    lose: () => {
      loseReply = true;
    },
  };
}

it("distinguishes the same write tool on two servers and uses the connection credential", async () => {
  const { tools, server, writes } = fixture();
  tools.connect({ ...server, name: "other", url: "https://other.example/mcp" });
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
  const { tools, server, writes, change } = fixture();
  const first = (await tools.list()).tools[0]!;
  change();
  expect(await tools.run(first, {})).toHaveProperty("error");
  const next = (await tools.list()).tools[0]!;
  tools.disconnect(server.name);
  expect((await tools.list()).tools).toEqual([]);
  tools.connect(server);
  expect(await tools.run(next, {})).toHaveProperty("error");
  expect(writes).toHaveLength(0);
});

it("never repeats a write with a lost reply", async () => {
  const { tools, writes, lose } = fixture();
  const selection = (await tools.list()).tools[0]!;
  lose();
  expect(await tools.run(selection, { text: "one" })).toMatchObject({
    error: expect.stringContaining("may have run"),
  });
  expect(writes).toEqual(["notes.example one"]);
});

it("releases stateful sessions and drops results arriving after disconnect", async () => {
  const { tools, closed, interrupt, writes } = fixture();
  const first = (await tools.list()).tools[0]!;
  expect(closed).toEqual(["session"]);
  interrupt();
  expect(await tools.run(first, { text: "one" })).toMatchObject({
    error: expect.stringContaining("may have run"),
  });
  expect(writes).toHaveLength(1);
  expect((await tools.list()).tools).toEqual([]);
});
