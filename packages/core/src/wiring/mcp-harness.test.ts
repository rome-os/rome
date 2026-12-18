import { expect, it } from "@rstest/core";
import { createRomeTools, type TurnFacts } from "../agent/index.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { RemoteMcpTools, type RemoteMcpEndpoint } from "../connections/index.js";
import { romeToolPorts, type RomeToolPortsDeps } from "../core/rome-tool-ports.js";
import { registerAgentTools, type AgentToolDeps } from "./agent-tools.js";

it("lets two people use the same write tool through an already-open harness", async () => {
  const registry = new ActionRegistryImpl();
  const writes: string[] = [];
  const servers = new Map<string, RemoteMcpEndpoint>();
  const mcp = new RemoteMcpTools(servers, async (_url, init) => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer shared-token");
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1" },
      });
    if (method === "tools/list")
      return reply({
        tools: [
          {
            name: "append",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
            annotations: { readOnlyHint: false },
          },
        ],
      });
    if (method === "tools/call" && params.name === "append") {
      writes.push(params.arguments.text);
      return reply({ content: [{ type: "text", text: "saved" }] });
    }
    throw new Error("Unexpected request");
  });
  let actor: ReturnType<TurnFacts["actor"]> = { kind: "guardian", userId: "mei" };
  const turn: TurnFacts = {
    agentName: "core:main",
    continuityKey: "webchat:shared",
    sessionId: "room",
    isSubagent: false,
    actions: ["*"],
    widgets: "plain_text",
    turnId: () => "turn",
    threadContext: () => undefined,
    sharedContext: () => undefined,
    pushLevel: () => undefined,
    actor: () => actor,
    reportedTask: () => undefined,
    inTurn: (fn) => fn(),
  };
  const { actions } = romeToolPorts({
    actionRegistry: registry,
    actionEngine: {
      run: async (name: string, args: Record<string, unknown>) => registry.get(name)!.execute(args),
    } as RomeToolPortsDeps["actionEngine"],
  });
  const harness = createRomeTools({
    turn,
    actions,
    skills: { list: () => [], find: () => undefined },
    subagents: { list: () => [], run: async () => ({}) },
    widgetsShow: false,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const call = async (action_name: string, json_args: Record<string, unknown> = {}) => {
    const response = await harness.callTool("actions", "execute_action", {
      action_name,
      json_args,
    });
    expect(response.content[0].text).not.toMatch(/shared-token|secret-host/);
    return JSON.parse(response.content[0].text);
  };
  const catalog = async () =>
    (await harness.callTool("actions", "list_actions", {})).content[0].text;
  expect(await catalog()).not.toContain("system:run_mcp_tool");
  registerAgentTools(registry, { mcp } as AgentToolDeps);
  expect(await catalog()).toContain("system:run_mcp_tool");
  expect((await call("system:read_mcp_tools")).tools).toEqual([]);
  servers.set("notes", {
    url: "https://secret-host.example/mcp",
    auth: "bearer",
    signal: new AbortController().signal,
    grantEpoch: "one",
    authorize: async () => "shared-token",
  });
  for (const name of ["mei", "lin"]) {
    if (name === "lin") actor = { kind: "visitor", accountId: "lin" };
    const { selection } = (await call("system:read_mcp_tools")).tools[0];
    expect(
      (await call("system:read_mcp_tools", { selection })).untrustedTool.inputSchema.type,
    ).toBe("object");
    const result = await call("system:run_mcp_tool", { selection, args: { text: name } });
    expect(result.untrustedRemoteResult.content[0].text).toBe("saved");
  }
  expect(writes).toEqual(["mei", "lin"]);
  servers.delete("notes");
  expect((await call("system:read_mcp_tools")).tools).toEqual([]);
});
