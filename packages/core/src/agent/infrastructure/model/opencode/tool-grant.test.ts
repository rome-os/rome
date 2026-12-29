import { expect, it, rs } from "@rstest/core";
import type { RomeToolGroup, RomeToolResult, RomeTools } from "../../../domain/rome-tools.js";
import { openCodeToolGrant } from "./tool-grant.js";

const binding = { sessionID: "thread", inputID: "input" };
const call = {
  ...binding,
  messageID: "message",
  callID: "call",
  name: "rome_actions_record",
  input: { value: 1 },
};
function result(text = "ok"): RomeToolResult {
  return { content: [{ type: "text", text }] };
}
function setup(
  options: {
    usedIDs?: Set<string>;
    endsTurn?: boolean;
    group?: RomeToolGroup;
    duplicate?: boolean;
    run?: () => Promise<RomeToolResult>;
  } = {},
) {
  const abort = new AbortController();
  const allowed = rs.fn(() => true);
  const callTool = rs.fn<RomeTools["callTool"]>(options.run ?? (async () => result()));
  const tool = {
    name: "record",
    description: "Test tool",
    formerNames: ["old"],
    endsTurn: options.endsTurn,
    inputSchema: {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
      additionalProperties: false,
    },
  };
  const usedIDs = options.usedIDs ?? new Set<string>();
  const grant = openCodeToolGrant({
    ...binding,
    tools: {
      listTools: (group) =>
        group !== (options.group ?? "actions") ? [] : options.duplicate ? [tool, tool] : [tool],
      callTool,
    },
    signal: abort.signal,
    usedIDs,
    allowed,
  });
  return { grant, abort, allowed, callTool, usedIDs };
}

it.each([
  "actions",
  "subagents",
  "skills",
  "ask_user",
] as const)("binds %s to the original group and call ID", async (group) => {
  const { grant, callTool } = setup({ group });
  const name = "rome_" + group + "_record";
  expect(grant.definitions.map((tool) => tool.name)).toEqual([name]);
  await grant.execute({ ...call, name });
  expect(callTool).toHaveBeenCalledWith(group, "record", call.input, { toolUseId: "call" });
});

it("refuses ambiguous names before opening the grant", () => {
  expect(() => setup({ duplicate: true })).toThrow("not authorized");
});

it("refuses unowned and indirect calls", async () => {
  const { grant, callTool } = setup();
  for (const change of [
    { sessionID: "other" },
    { inputID: "stale" },
    { name: "execute" },
    { name: "rome_actions_old" },
    { codemode: true },
    { automation: {} },
  ]) {
    await expect(grant.execute({ ...call, ...change })).rejects.toThrow("not authorized");
  }
  expect(callTool).not.toHaveBeenCalled();
});

it("checks permissions again after discovery", async () => {
  const { grant, allowed, callTool, abort } = setup();
  allowed.mockReturnValue(false);
  await expect(grant.execute(call)).rejects.toThrow("not authorized");
  allowed.mockReturnValue(true);
  abort.abort();
  await expect(grant.execute(call)).rejects.toThrow("not authorized");
  expect(callTool).not.toHaveBeenCalled();
});

it("returns one result for concurrent duplicates, never for conflicting or historical IDs", async () => {
  const { grant, usedIDs, callTool } = setup();
  const both = await Promise.all([grant.execute(call), grant.execute(call)]);
  expect(both).toEqual([result(), result()]);
  both[0].content[0].text = "changed";
  expect(await grant.execute(call)).toEqual(result());
  for (const change of [{ input: { value: 2 } }, { messageID: "other" }])
    await expect(grant.execute({ ...call, ...change })).rejects.toThrow("not authorized");
  expect(callTool).toHaveBeenCalledTimes(1);
  const next = setup({ usedIDs });
  await expect(next.grant.execute(call)).rejects.toThrow("not authorized");
  expect(next.callTool).not.toHaveBeenCalled();
});

it.each([
  { pendingApproval: true },
  { pendingInteraction: true },
  { showWidget: true, waits: true },
])("parks the turn before another effect: %j", async (card) => {
  const raw = result(JSON.stringify(card));
  const { grant, callTool } = setup({ run: async () => raw });
  const first = grant.execute(call);
  expect(grant.canRequest()).toBe(false);
  const second = grant.execute({ ...call, callID: "second" });
  expect(await first).toEqual(raw);
  await expect(second).rejects.toThrow("not authorized");
  expect(callTool).toHaveBeenCalledTimes(1);
  expect(grant.paused).toBe(true);
  expect(grant.settled).toBe(true);
  expect(grant.canRequest()).toBe(false);
});

it("continues when a conditional tool returns without a card", async () => {
  const { grant } = setup({ endsTurn: true });
  await grant.execute(call);
  expect(grant.canRequest()).toBe(true);
});

it("returns a recoverable error for invalid arguments and reserves the call ID", async () => {
  const { grant, callTool } = setup();
  const invalid = { ...call, input: { value: "wrong" } };
  const error = await grant.execute(invalid);
  expect(error.isError).toBe(true);
  expect(await grant.execute(invalid)).toEqual(error);
  await expect(grant.execute(call)).rejects.toThrow("not authorized");
  expect(
    (await grant.execute({ ...call, callID: "extra", input: { value: 1, sessionID: "other" } }))
      .isError,
  ).toBe(true);
  expect(callTool).not.toHaveBeenCalled();
  expect(await grant.execute({ ...call, callID: "retry" })).toEqual(result());
});

it("preserves a tool's error result", async () => {
  const refused = { ...result("denied"), isError: true };
  const { grant } = setup({ run: async () => refused });
  expect(await grant.execute(call)).toEqual(refused);
  expect(grant.canRequest()).toBe(true);
});

it("leaves uncertain effects unsettled and never dispatches again", async () => {
  const { grant, callTool, usedIDs } = setup({
    run: async () => {
      throw new Error("sensitive");
    },
  });
  await expect(grant.execute(call)).rejects.toThrow(/^OpenCode tool outcome uncertain$/);
  expect(grant.settled).toBe(false);
  expect(usedIDs.has("call")).toBe(true);
  await expect(grant.execute(call)).rejects.toThrow("not authorized");
  expect(callTool).toHaveBeenCalledTimes(1);
});

it("revocation during an effect blocks the queued sibling and a clean restart", async () => {
  const { grant, abort, callTool } = setup({
    run: async () => {
      abort.abort();
      return result("recorded");
    },
  });
  const outcomes = await Promise.allSettled([
    grant.execute(call),
    grant.execute({ ...call, callID: "other" }),
  ]);
  expect(outcomes.map((item) => item.status)).toEqual(["rejected", "rejected"]);
  expect(callTool).toHaveBeenCalledTimes(1);
  expect(grant.settled).toBe(false);
  expect(grant.canRequest()).toBe(false);
});

it("makes the implicit subagent object explicit without changing Rome's schema", () => {
  const inputSchema = { properties: { prompt: { type: "string" } }, required: ["prompt"] };
  const grant = openCodeToolGrant({
    ...binding,
    signal: new AbortController().signal,
    allowed: () => true,
    usedIDs: new Set(),
    tools: {
      listTools: (group) =>
        group === "subagents" ? [{ name: "child", description: "child", inputSchema }] : [],
      callTool: async () => result(),
    },
  });
  expect(grant.definitions[0].input).toEqual({ ...inputSchema, type: "object" });
  expect(inputSchema).not.toHaveProperty("type");
});

it("does not start an effect if Stop wins the mutex acquisition", async () => {
  const { grant, callTool } = setup();
  const stop = new AbortController();
  const queued = grant.execute(call, stop.signal);
  stop.abort();
  expect(await queued).toMatchObject({ isError: true });
  expect(callTool).not.toHaveBeenCalled();
});
