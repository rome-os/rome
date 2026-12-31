// A connected service's tools as agents, routines and apps reach them: through
// the registry, the engine, its journal and its approvals, on a made-up service
// whose accounts differ.

import { defineAction, z } from "@rome-os/app-runtime";
import { afterEach, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { NO_EVENTS } from "../test/no-events.js";
import { hashArgs, type JournalEntry } from "../apps/actions/replay.js";
import type { PreviewPayload } from "../apps/actions/types.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { createRoutine } from "../routines/create.js";
import { createTestDb } from "../test/db.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { proposeRoutine } from "../test/propose-routine.js";
import { ConnectionActions, serviceOfAction } from "../connections/connection-actions.js";
import {
  RomeConnections,
  type HeldConnection,
} from "../connections/connection-layer/connections.js";
import { NoAnswer, type ServiceTool } from "../connections/service-adapter.js";

let rome: TestRome;
afterEach(() => rome?.cleanup());

const tool = (
  name: string,
  properties: string[],
  over: Partial<ServiceTool> = {},
): ServiceTool => ({
  name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(properties.map((each) => [each, { type: "string" }])),
    required: properties,
    additionalProperties: false,
  },
  ...over,
});
const send = tool("send", ["account"], {
  rome: {
    approval: { untouched: "Nothing was sent.", card: () => ({ title: "Send", summary: "" }) },
  },
});
const read = tool("read", ["id"], { annotations: { readOnlyHint: true } });
const forApps = tool("raw", [], { rome: { appAccess: { sideEffects: "write" } } as never });

async function bank() {
  const calls: { on: string; name: string; args: unknown }[] = [];
  const account = (name: string, tools: ServiceTool[]): HeldConnection => ({
    connectionId: `c-${name}`,
    kind: "bank",
    service: "bank",
    label: "Bank",
    account: name,
    scopes: [],
    tools,
    receiveEvents: () => Effect.never,
    callTool: async (called, args) => {
      calls.push({ on: name, name: called, args });
      if (args.id === "lost") throw new NoAnswer({});
      return { content: [{ type: "text", text: `done on ${name}` }] };
    },
  });
  const accounts = [
    account("ann", [send, read, forApps]),
    account("bob", [send, tool("read", ["id", "page"], { annotations: read.annotations })]),
  ];
  rome = await createTestRome();
  const connections = new RomeConnections({
    events: NO_EVENTS,
    held: {
      all: () => accounts,
      services: () => [{ id: "bank", label: "Bank", kind: "bank", events: [] }],
    },
    claimApproval: (id, { service, account: on, tool: name, args }, card) =>
      rome.repos.approvals.claimApprovedEffect(id, `${service}:${name}`, hashArgs(args), {
        account: on,
        card: { kind: "generic", ...card },
      }),
    offersCard: () => true,
  });
  const actions = new ConnectionActions(connections);
  rome.actionRegistry.provide(actions);
  const run = (
    name: string,
    args: Record<string, unknown>,
    on?: string,
    initiator = "agent:main",
  ) => rome.actionEngine.run(name, args, { initiator, account: on });
  /** Approves a call as asked, and answers what its card showed. */
  const approve = async (args: Record<string, unknown>, on: string) => {
    const pending = await run("bank:send", args, on);
    if (pending.status !== "pending_approval") throw new Error(JSON.stringify(pending));
    const { approvalId } = pending.approval;
    const { payload } = (await rome.repos.approvals.findById(approvalId))!;
    await rome.repos.approvals.resolvePending(approvalId, "approve", "guardian");
    await rome.approvalHandler.onApproved(approvalId);
    return { approvalId, payload: payload as { account: string; preview: PreviewPayload } };
  };
  return { accounts, actions, connections, calls, run, approve };
}

it("offers one action for each tool of a service, whatever else calls it", async () => {
  const { accounts } = await bank();
  const names = () =>
    rome.actionRegistry
      .getForAgent(["*"])
      .flatMap(({ config: { name } }) => (name.startsWith("bank") ? [name] : []));
  expect(names()).toEqual(["bank:send", "bank:read", "bank:raw"]);
  expect(rome.actionRegistry.get("bank:read")!.config.description).toContain("ann | bob");
  accounts.length = 0;
  expect(names()).toEqual([]);
});

it("runs on the account beside the arguments, and gives the service its own as written", async () => {
  const { run, calls } = await bank();
  expect(await run("bank:read", { id: "1", page: "2" }, "bob")).toEqual({
    status: "ok",
    data: "done on bob",
  });
  // What a routine adds to its arguments is not the service's.
  await run("bank:read", { id: "1", __triggerPayload: { at: "now" } }, "ann", "routine:x");
  expect(calls).toEqual([
    { on: "bob", name: "read", args: { id: "1", page: "2" } },
    { on: "ann", name: "read", args: { id: "1" } },
  ]);
  for (const [on, why] of [
    [undefined, "ann, bob"],
    ["zoe", "zoe"],
  ] as const)
    expect(await run("bank:read", { id: "1" }, on)).toMatchObject({
      status: "error",
      error: expect.stringContaining(why),
    });
  expect(await run("system:send_message", {}, "ann").catch(String)).toMatch(/not found/);
  expect(calls).toHaveLength(2);
});

it("says that a call the service did not answer has an unknown outcome", async () => {
  const { run } = await bank();
  expect(await run("bank:read", { id: "lost" }, "ann")).toMatchObject({
    status: "error",
    error: expect.stringContaining("Bank did not answer bank:read. Call it again."),
  });
});

it("asks for approval on a card that names the account, and runs on that account alone", async () => {
  const { approve, calls, accounts, run } = await bank();
  const args = { account: "77" };
  const { payload } = await approve(args, "ann");
  expect(payload.account).toBe("ann");
  expect(JSON.stringify(payload.preview)).toContain("ann");
  expect(calls).toEqual([{ on: "ann", name: "send", args }]);
  // The same arguments on another account ask again.
  expect(await run("bank:send", args, "bob")).toMatchObject({ status: "pending_approval" });
  // An account left out is filled in before the card is made.
  accounts.pop();
  const filled = await run("bank:send", args);
  if (filled.status !== "pending_approval") throw new Error("Expected approval");
  const row = await rome.repos.approvals.findById(filled.approval.approvalId);
  expect(row!.payload).toMatchObject({ account: "ann", rootAccount: "ann" });
  // A call that cannot run is refused, with no card.
  expect(await run("bank:send", {}, "ann")).toMatchObject({
    status: "error",
    error: expect.stringContaining("Nothing was sent."),
  });
  expect(calls).toHaveLength(1);
});

it("the card says which account it runs on, also when its text says that name", async () => {
  const { approve, accounts } = await bank();
  const card = { title: "Send", summary: "To ann" };
  accounts[0].tools = [
    { ...send, rome: { approval: { untouched: "Nothing was sent.", card: () => card } } },
  ];
  const { payload } = await approve({ account: "77" }, "ann");
  expect(payload.preview).toMatchObject({ fields: [{ label: "Account", value: "ann" }] });
});

it("an approval that waited through the upgrade does not run again what came before it", async () => {
  const { calls, run } = await bank();
  // Two calls of one app action, the second of which asks, as a Rome from before
  // calls named their account recorded them.
  const earlier = { id: "1" };
  const row = (sequence: number, over: Partial<JournalEntry>): JournalEntry => ({
    sequence,
    actionName: "bank:read",
    argsHash: hashArgs(earlier),
    args: earlier,
    result: { status: "ok", data: "done before" },
    status: "completed",
    ...over,
  });
  rome.actionRegistry.register({
    config: {
      name: "parent",
      type: "system",
      description: "",
      complexity: "simple",
      speed: "fast",
      reliability: "high",
      sideEffects: "write",
    },
    execute: () => run("bank:read", earlier, "ann"),
  });
  expect(await rome.actionEngine.run("parent", {}, { replayJournal: [row(0, {})] })).toMatchObject({
    data: "done before",
  });
  expect(calls).toEqual([]);
});

it.each([
  ["swapped for another", undefined, ["carl"]],
  ["joined by another", undefined, ["ann", "carl"]],
  ["swapped, and the call named it", "ann", ["carl"]],
])("an approval does not repeat an earlier write when its account was %s", async (_, on, then) => {
  const { accounts, calls, run } = await bank();
  const [ann] = accounts;
  ann.tools = [tool("write", ["id"])];
  accounts.splice(0, 2, ann);
  const config = {
    type: "system" as const,
    description: "",
    complexity: "simple" as const,
    speed: "fast" as const,
    reliability: "high" as const,
    sideEffects: "write" as const,
  };
  let approvedRuns = 0;
  rome.actionRegistry.register({
    config: { ...config, name: "asks", requiresApproval: true },
    execute: async () => {
      approvedRuns++;
      return { status: "ok", data: "" };
    },
  });
  rome.actionRegistry.register({
    config: { ...config, name: "parent" },
    execute: async () => {
      await run("bank:write", { id: "1" }, on);
      return run("asks", {});
    },
  });
  const waiting = await run("parent", {});
  if (waiting.status !== "pending_approval") throw new Error(JSON.stringify(waiting));
  const { callTool } = ann;
  const carl = { ...ann, connectionId: "c-carl", account: "carl", callTool };
  accounts.splice(0, 1, ...[ann, carl].filter(({ account }) => then.includes(account)));
  const { approvalId } = waiting.approval;
  await rome.repos.approvals.resolvePending(approvalId, "approve", "guardian");
  await rome.approvalHandler.onApproved(approvalId);
  expect(calls).toHaveLength(1);
  expect(approvedRuns).toBe(1);
});

it("an approved call that left its account out does not run on the account that replaced it", async () => {
  const { accounts, calls, run } = await bank();
  const [ann, bob] = accounts;
  accounts.splice(0, 2, ann);
  const waiting = await run("bank:send", { account: "77" });
  if (waiting.status !== "pending_approval") throw new Error(JSON.stringify(waiting));
  accounts.splice(0, 1, bob);
  const { approvalId } = waiting.approval;
  await rome.repos.approvals.resolvePending(approvalId, "approve", "guardian");
  await rome.approvalHandler.onApproved(approvalId);
  expect(calls).toEqual([]);
});

it("an approval given for one account does not run on another", async () => {
  const { calls, connections, approve } = await bank();
  const args = { account: "77" };
  const { approvalId } = await approve(args, "ann");
  const on = (account: string) =>
    Effect.runPromise(
      Effect.flip(
        connections.callTool({
          service: "bank",
          account,
          tool: "send",
          args,
          approval: approvalId,
        }),
      ),
    );
  expect(await on("bob")).toMatchObject({ reason: "needs_approval" });
  // Spent on the account it was given for.
  expect(await on("ann")).toMatchObject({ reason: "needs_approval" });
  expect(calls).toHaveLength(1);
});

it("a routine is saved with the account it means, or not at all", async () => {
  const { accounts } = await bank();
  const testDb = createTestDb();
  const routines = new RoutinesRepository(testDb.db);
  const save = (over: Record<string, unknown>) =>
    createRoutine(
      {
        name: "r",
        trigger: { type: "manual" },
        actionName: "bank:read",
        args: { id: "1" },
        ...over,
      },
      {
        routinesRepo: routines,
        routineEngine: { activate: async () => {}, deactivate: async () => {} } as never,
        actionRegistry: rome.actionRegistry,
        resolveOneOffDate: async (trigger) => trigger,
      },
      { kind: "person" },
    );
  expect(await save({})).toMatchObject({
    error: expect.stringContaining("ann, bob"),
    actionAccounts: ["ann", "bob"],
  });
  // Each account's own schema decides.
  expect(await save({ account: "bob" })).toMatchObject({ error: expect.stringContaining("page") });
  accounts.pop();
  expect(await save({})).toMatchObject({ status: "ok" });
  expect(await routines.findAll()).toMatchObject([
    { actionName: "bank:read", account: "ann", args: { id: "1" } },
  ]);
  testDb.close();
});

it("shows no card for a routine that must say which account, and lists them", async () => {
  const { accounts } = await bank();
  const { refused, text } = await proposeRoutine(rome, "bank:read");
  expect(refused).toBe(true);
  expect(text).toContain("ann, bob");
  expect((await proposeRoutine(rome, "bank:read", "bob")).refused).toBe(false);
  // One account goes without saying, and a service may be connected after the card is made.
  accounts.pop();
  expect((await proposeRoutine(rome, "bank:read")).refused).toBe(false);
  accounts.pop();
  expect((await proposeRoutine(rome, "bank:read")).refused).toBe(false);
});

it("saves no routine on an action that names the service in its arguments, but not the account", async () => {
  const { accounts } = await bank();
  rome.actionRegistry.register(
    defineAction({
      config: {
        name: "relay:request",
        type: "custom",
        description: "Calls a service.",
        complexity: "simple",
        speed: "fast",
        reliability: "high",
        sideEffects: "write",
      },
      schema: z.object({
        toolkit: z.string(),
        account: z.string().optional().meta({ "x-account-of": "toolkit" }),
      }),
      execute: async () => ({ status: "ok" }),
    }),
  );
  const testDb = createTestDb();
  const save = (args: Record<string, unknown>) =>
    createRoutine(
      { name: "r", trigger: { type: "manual" }, actionName: "relay:request", args },
      {
        routinesRepo: new RoutinesRepository(testDb.db),
        routineEngine: { activate: async () => {}, deactivate: async () => {} } as never,
        actionRegistry: rome.actionRegistry,
        resolveOneOffDate: async (trigger) => trigger,
      },
      { kind: "person" },
    );
  const propose = (args: Record<string, unknown>) =>
    proposeRoutine(rome, "relay:request", undefined, args);
  const which = expect.stringContaining("ann, bob");
  // Named beside the arguments, no click on the card could turn it on.
  expect(await proposeRoutine(rome, "relay:request", "bob", { toolkit: "Bank" })).toMatchObject({
    refused: true,
    text: expect.stringContaining("among its arguments, as account"),
  });

  expect(await save({ toolkit: "Bank" })).toMatchObject({ status: "error", error: which });
  expect(await propose({ toolkit: "Bank" })).toMatchObject({ refused: true, text: which });
  // With the account, or for a service Rome holds no account of, nothing is asked.
  for (const args of [{ toolkit: "Bank", account: "bob" }, { toolkit: "elsewhere" }]) {
    expect(await save(args)).toMatchObject({ status: "ok" });
    expect(await propose(args)).toMatchObject({ refused: false });
  }
  accounts.pop();
  expect(await save({ toolkit: "Bank" })).toMatchObject({ status: "ok" });
  expect(await propose({ toolkit: "Bank" })).toMatchObject({ refused: false });
  testDb.close();
});

it("a call to a service that is not connected says what to connect", async () => {
  const { accounts, run, connections } = await bank();
  accounts.length = 0;
  expect(await run("bank:read", { id: "1" }, "ann")).toMatchObject({
    status: "error",
    error: expect.stringContaining("bank_not_connected: connection_required"),
  });
  expect(rome.actionRegistry.getForAgent(["*", "bank:read"])).not.toContainEqual(
    expect.objectContaining({ config: expect.objectContaining({ name: "bank:read" }) }),
  );
  expect(serviceOfAction(connections, "bank:read")).toBe("bank");
  expect(serviceOfAction(connections, "system:read")).toBeUndefined();
});
