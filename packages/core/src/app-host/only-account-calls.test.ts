// Routines saved while a service had one account, when a second is connected. The
// registry, the routines, the engine and Events run for real; the service is made up.

import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { defineAction, z } from "@rome-os/app-runtime";
import { Effect } from "effect";
import type { ActionEngine } from "../apps/actions/engine.js";
import { heldConnections } from "../connections/held-connections.js";
import { ConnectionRegistry } from "../connections/registry.js";
import { DrizzleConnectionsRepository } from "../connections/repository-db.js";
import type { ConnectionDescriptor } from "../connections/types.js";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { Events } from "../events/events.js";
import { systemClock } from "../lib/clock.js";
import { RoutineEngine } from "../routines/engine.js";
import { EventBusTriggerProvider } from "../routines/event-bus-trigger-provider.js";
import type { Trigger } from "../routines/types.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { nameOnlyAccount } from "./only-account-calls.js";

const PUSH = "provider:event:forge.push";
const manual: Trigger = { type: "manual" };

const forge: ConnectionDescriptor = {
  connectionKind: "forge",
  agentSummary: "A service for tests.",
  needsRomeCloud: false,
  label: "Forge",
  grant: "account",
  accountIdOf: ({ login }) => String(login),
  accountText: ({ login }) => String(login),
  address: "https://forge.example",
  serviceId: "forge",
  capabilities: {},
  adapter: {
    requestAccess: () => Effect.never,
    renewAccess: (_address, credential) => Effect.succeed(credential),
    revokeAccess: () => Effect.void,
    tools: () => [],
    events: () => [],
    createClient: () => ({
      callTool: () => Effect.die("not called"),
      followEvents: () => Effect.never,
      close: Effect.void,
    }),
  },
};

/** Calls whichever service its arguments name, and takes the account there too. */
const request = defineAction({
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
});

/** Sends on the channel its arguments name, or on the one its platform has. */
const say = defineAction({
  config: { ...request.config, name: "relay:say" },
  schema: z.object({
    channel: z.string().optional().meta({ "x-channel-of": "platform" }),
    platform: z.string().optional(),
  }),
  execute: async () => ({ status: "ok" }),
});
const actions = new Map([request, say].map((action) => [action.config.name, action]));

let testDb: TestDb;
let routines: RoutinesRepository;
let engine: RoutineEngine;
let events: Events;
let registry: ConnectionRegistry;
let channels: ChannelRecordsRepository;
/** Each call a routine made: the action, the account beside it, and the one in its arguments. */
let calls: string[];
/** Runs after the routines are named, still in the connection's transaction. */
let afterNaming: () => void;

beforeEach(async () => {
  testDb = createTestDb();
  routines = new RoutinesRepository(testDb.db);
  channels = new ChannelRecordsRepository(testDb.db, () => null);
  events = new Events(testDb.db);
  calls = [];
  afterNaming = () => {};
  engine = new RoutineEngine(
    routines,
    new RoutineRunsRepository(testDb.db),
    {
      run: async (action: string, args: { account?: string }, on: { account?: string }) => {
        calls.push(`${action} ${on.account ?? args.account ?? "-"}`);
        return { status: "ok" };
      },
    } as unknown as ActionEngine,
    0,
    systemClock,
  );
  engine.registerProvider("event-bus", new EventBusTriggerProvider(events, routines));
  registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(testDb.db),
    onEvent: (tx, event) => {
      if (event.kind === "disconnected") channels.vacate(tx, event.connection.id);
      if (event.kind !== "connected") return;
      nameOnlyAccount(
        {
          held: heldConnections(registry),
          routines,
          engine,
          channels,
          actions: { get: (name) => actions.get(name) },
        },
        tx,
        { ...event.connection, platform: event.account?.platform },
      );
      channels.claim(tx, { ...event.connection, account: event.account }, new Date());
      afterNaming();
    },
  });
  registry.register(forge);
  await registry.load();
});

afterEach(async () => {
  engine.stop();
  await registry.stopAll();
  testDb.close();
});

const connect = (login: string) =>
  registry.giveGrant(
    "forge",
    undefined,
    "account",
    { material: { token: login }, expiresAt: "never" },
    { login },
    { newConnection: true },
  );

const save = (name: string, over: Partial<Parameters<RoutinesRepository["create"]>[0]>) =>
  routines.create({
    name,
    trigger: manual,
    actionName: "forge:merge",
    args: {},
    createdBy: { kind: "anonymous" },
    ...over,
  });

const saved = async () =>
  Object.fromEntries(
    (await routines.listRoutines()).map(({ name, account, trigger }) => [
      name,
      [account, trigger.type === "event-bus" ? trigger.account : undefined],
    ]),
  );

const push = async (account: string) => {
  events.publish(PUSH, { id: crypto.randomUUID(), publisher: "connector", data: { account } });
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};

it("keeps them on the only account, a paused one and an agent's wait too", async () => {
  await connect("yu");
  await save("tool", {});
  await save("paused", { enabled: false });
  await save("event", {
    actionName: "system:summon",
    trigger: { type: "event-bus", eventName: ` ${PUSH}` },
  });
  await save("wait", {
    actionName: "system:resume_session",
    trigger: { type: "event-bus", eventName: PUSH, once: true },
  });
  await save("other", {
    actionName: "forge-notes:merge",
    trigger: { type: "event-bus", eventName: "provider:event:forgery.push" },
  });
  expect((await saved()).tool).toEqual([undefined, undefined]);

  await connect("li");

  const named = {
    tool: ["yu", undefined],
    paused: ["yu", undefined],
    event: [undefined, "yu"],
    wait: [undefined, "yu"],
    other: [undefined, undefined],
  };
  expect(await saved()).toEqual(named);

  // With two there is no only one, so a third names nothing.
  await save("later", {});
  await connect("mo");
  expect(await saved()).toEqual({ ...named, later: [undefined, undefined] });
});

it("keeps an active one firing for that account only, and calling with it", async () => {
  await connect("yu");
  await save("event", { trigger: { type: "event-bus", eventName: PUSH } });
  await engine.start();
  await push("yu");
  expect(calls).toEqual(["forge:merge -"]);

  await connect("li");
  await push("li");
  expect(calls).toEqual(["forge:merge -"]);
  await push("yu");
  expect(calls).toEqual(["forge:merge -", "forge:merge yu"]);
});

it("adds no second account when they cannot be saved", async () => {
  await connect("yu");
  await save("tool", {});
  afterNaming = () => {
    throw new Error("the disk is full");
  };
  await expect(connect("li")).rejects.toThrow("the disk is full");
  expect(registry.all().map(({ profile }) => profile.login)).toEqual(["yu"]);
  expect((await saved()).tool).toEqual([undefined, undefined]);
});

it("keeps a call that names the service in its arguments on the only account", async () => {
  await connect("yu");
  const relay = { actionName: "relay:request" };
  await save("call", { ...relay, args: { toolkit: "Forge", path: "/x" }, enabled: false });
  await save("named", { ...relay, args: { toolkit: "forge", account: "mo" } });
  await save("another service", { ...relay, args: { toolkit: "mill" } });
  await save("another action", { actionName: "relay:other", args: { toolkit: "forge" } });
  await save("live", {
    ...relay,
    args: { toolkit: "forge" },
    trigger: { type: "event-bus", eventName: "clock.tick" },
  });
  await engine.start();

  await connect("li");

  const args = Object.fromEntries((await routines.listRoutines()).map((r) => [r.name, r.args]));
  expect(args).toEqual({
    call: { toolkit: "Forge", path: "/x", account: "yu" },
    named: { toolkit: "forge", account: "mo" },
    "another service": { toolkit: "mill" },
    "another action": { toolkit: "forge" },
    live: { toolkit: "forge", account: "yu" },
  });
  events.publish("clock.tick", { id: crypto.randomUUID(), publisher: "clock", data: {} });
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
  expect(calls).toEqual(["relay:request yu"]);
});

it("keeps a call that names a platform on the channel of the only account there", async () => {
  await connect("yu");
  const [yu] = registry.all();
  const channel = channels.idOf(yu.id);
  const ways = { actionName: "relay:say" };
  await save("platform", { ...ways, args: { platform: "forge", text: "hi" }, enabled: false });
  await save("channel", { ...ways, args: { channel: "ops" } });
  await save("another platform", { ...ways, args: { platform: "mill" } });

  await connect("li");
  const kept = {
    platform: { channel, text: "hi" },
    channel: { channel: "ops" },
    "another platform": { platform: "mill" },
  };
  const args = async () =>
    Object.fromEntries((await routines.listRoutines()).map((r) => [r.name, r.args]));
  expect(channel).toEqual(expect.any(String));
  expect(await args()).toEqual(kept);

  // With two there is no only one, so a third names nothing.
  await save("later", { ...ways, args: { platform: "forge" } });
  await connect("mo");
  expect(await args()).toEqual({ ...kept, later: { platform: "forge" } });
});

it("counts an account that comes back as the one being added", async () => {
  const saved = { actionName: "relay:say", args: { platform: "forge" } };
  const args = async () => (await routines.listRoutines()).map((r) => r.args);
  await connect("yu");
  await registry.remove(registry.all()[0].id);
  await save("alone", saved);
  await connect("yu");
  expect(await args()).toEqual([saved.args]);

  await connect("li");
  const li = registry.all().find(({ profile }) => profile.login === "li");
  const yu = registry.all().find(({ profile }) => profile.login === "yu");
  if (!li || !yu) throw new Error("expected both accounts");
  await registry.remove(yu.id);
  await save("without yu", saved);
  await connect("yu");
  expect(await args()).toEqual([
    { channel: expect.any(String) },
    { channel: channels.idOf(li.id) },
  ]);
});
