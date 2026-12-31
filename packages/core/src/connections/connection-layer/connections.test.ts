// The rules of the connection layer itself, on a made-up service whose accounts
// differ in their tools. Every real service runs contract.test.ts.

import { expect, it } from "@rstest/core";
import { Effect } from "effect";
import { NO_EVENTS } from "../../test/no-events.js";
import type { ServiceTool } from "../service-adapter.js";
import { type NotRun, RomeConnections, type HeldConnection, type ToolCall } from "./connections.js";

/** A tool with an argument of its own that is called `account`. */
const move = (properties: string[]): ServiceTool => ({
  name: "move",
  description: "Moves money.",
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(properties.map((name) => [name, { type: "string" }])),
    required: properties,
    additionalProperties: false,
  },
  rome: {
    permission: { granted: (scopes) => scopes.includes("move") },
    approval: {
      untouched: "No money moved.",
      card: () => ({ title: "Move money", summary: "Moves it." }),
    },
    secretArgs: ["account"],
  },
});
const read: ServiceTool = {
  name: "read",
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
};

function bank() {
  const calls: { from: string; name: string; args: unknown }[] = [];
  const claimed: unknown[] = [];
  const account = (
    name: string,
    tools: ServiceTool[],
    over: Partial<HeldConnection> = {},
  ): HeldConnection => ({
    connectionId: `c-${name}`,
    kind: "bank",
    service: "bank",
    label: "Bank",
    account: name,
    scopes: ["move"],
    tools,
    receiveEvents: () => Effect.never,
    callTool: async (tool, args) => {
      calls.push({ from: name, name: tool, args });
      return { content: [{ type: "text", text: "done" }] };
    },
    ...over,
  });
  const accounts = [
    account("ann@x.com", [move(["account"]), read]),
    account("bob@x.com", [move(["account", "note"])]),
  ];
  const connections = new RomeConnections({
    events: NO_EVENTS,
    held: {
      all: () => accounts,
      services: () => [{ id: "bank", label: "Bank", kind: "bank", events: [] }],
    },
    claimApproval: async (id, call) => {
      claimed.push(call);
      return id === "good";
    },
    offersCard: () => true,
  });
  const run = (call: Omit<ToolCall, "service">) =>
    Effect.runPromise(connections.callTool({ service: "bank", ...call }));
  const refused = (call: Omit<ToolCall, "service">) =>
    Effect.runPromise(
      Effect.flip(connections.callTool({ service: "bank", ...call })),
    ) as Promise<NotRun>;
  return { accounts, account, calls, claimed, connections, run, refused };
}

it("lists each tool once, with the accounts that have it and the schema of each", () => {
  const [moves, reads] = bank().connections.tools();
  expect(moves).toMatchObject({
    service: "bank",
    name: "move",
    needsApproval: true,
    secretArgs: ["account"],
    accounts: [
      { account: "ann@x.com", inputSchema: { required: ["account"] } },
      { account: "bob@x.com", inputSchema: { required: ["account", "note"] } },
    ],
  });
  expect(reads).toMatchObject({ needsApproval: false, accounts: [{ account: "ann@x.com" }] });
});

it("calls a tool one that only reads when it only reads in every account", () => {
  const readOnly = (...hints: (boolean | undefined)[]) => {
    const { connections, accounts, account } = bank();
    const tools = hints.map((readOnlyHint) => ({ ...read, annotations: { readOnlyHint } }));
    accounts.splice(0, 2, ...tools.map((tool, i) => account(`${i}@x.com`, [tool])));
    return connections.tools()[0].annotations?.readOnlyHint === true;
  };
  expect(readOnly(true, true)).toBe(true);
  for (const other of [false, undefined]) {
    expect([readOnly(true, other), readOnly(other, true)]).toEqual([false, false]);
  }
});

it("checks a call against the tools and the schema of its own account", async () => {
  const { refused, calls } = bank();
  expect(await refused({ account: "bob@x.com", tool: "read", args: {} })).toMatchObject({
    reason: "unknown_tool",
  });
  expect(
    await refused({ account: "bob@x.com", tool: "move", args: { account: "77" } }),
  ).toMatchObject({ reason: "bad_arguments" });
  expect(calls).toEqual([]);
});

it("keeps an argument called account apart from the account of the call", async () => {
  const { run, calls, claimed } = bank();
  const call = { account: "ann@x.com", tool: "move", args: { account: "77" } };
  await run({ ...call, approval: "good" });
  expect(calls).toEqual([{ from: "ann@x.com", name: "move", args: { account: "77" } }]);
  expect(claimed).toEqual([{ service: "bank", ...call }]);
});

it("asks for approval last, on a card that names the account", async () => {
  const { refused, accounts, calls, claimed } = bank();
  const call = { account: "ann@x.com", tool: "move", args: { account: "77" } };
  const asks = await refused(call);
  expect(asks).toMatchObject({
    reason: "needs_approval",
    card: { title: "Move money", fields: [{ label: "Account", value: "ann@x.com" }] },
  });
  expect(asks.message).toContain("No money moved.");
  accounts[0].scopes = [];
  const denied = await refused({ ...call, approval: "good" });
  expect(denied.reason).toBe("not_permitted");
  expect(denied.card).toBeUndefined();
  accounts[0].callTool = undefined;
  expect(await refused({ ...call, approval: "good" })).toMatchObject({ reason: "needs_reconnect" });
  expect(claimed).toEqual([]);
  expect(calls).toEqual([]);
});

it("says which account a call means, by the rule a call follows", async () => {
  const { connections, accounts, account, refused } = bank();
  const meant = (name?: string) =>
    Effect.runPromise(connections.accountFor({ service: "bank", account: name, tool: "read" }));
  expect(await meant("ANN@x.com")).toBe("ann@x.com");
  await expect(meant()).rejects.toMatchObject({ reason: "which_account" });
  accounts.pop();
  expect(await meant()).toBe("ann@x.com");
  await expect(meant("bob@x.com")).rejects.toMatchObject({ reason: "not_connected" });
  // Two connections under one name: Rome cannot tell them apart, so neither runs.
  accounts.push(account("ann@x.com", [read]));
  expect(await refused({ account: "ann@x.com", tool: "read", args: {} })).toMatchObject({
    reason: "which_account",
  });
});
