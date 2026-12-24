// The tools of devices as agents, routines and apps reach them: through the
// registry and the engine, on a Rome Node whose devices are the test's.

import { readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { Effect } from "effect";
import type { SessionActor } from "../access/session-actor.js";
import { worksForTeam } from "../access/team.js";
import { withAskingDevice } from "../apps/actions/asking-device.js";
import type { TurnFacts } from "../agent/index.js";
import { romeToolPorts } from "../core/rome-tool-ports.js";
import { TEAM_REFUSED, type ToolTurn } from "../apps/actions/agent-tool.js";
import type { ThreadContext } from "../core/types.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import type { DeviceReport, Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { createRoutine } from "../routines/create.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { proposeRoutine } from "../test/propose-routine.js";
import {
  CUT_LINE,
  DeviceError,
  startRomeNode,
  type TestDevice,
  type TestRomeNode,
  WithBytes,
} from "../test/rome-node.js";
import { DeviceActions } from "./device-actions.js";

let node: TestRomeNode;
let testDb: TestDb;
let rome: TestRome;
let devices: Devices;
let actions: DeviceActions;
/** The names that Rome knows without asking. */
let names: Map<string, string>;

beforeEach(async () => {
  names = new Map();
  node = await startRomeNode();
  testDb = createTestDb();
  rome = await createTestRome();
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: () => {},
    createClient: node.createClient,
  });
  actions = new DeviceActions(
    devices,
    ({ actor }) => worksForTeam(actor, { isCloudEmailAllowed: (email) => email === MEMBER.email }),
    (device) => names.get(device),
  );
  rome.actionRegistry.provide(actions);
});
afterEach(async () => {
  await rome.cleanup();
  await node.close();
  testDb.close();
});

const schemaOf = (...properties: string[]) => ({
  type: "object",
  properties: Object.fromEntries(properties.map((name) => [name, { type: "number" }])),
  required: ["length"],
  additionalProperties: false,
});
const report = (device: TestDevice, on = true, inputSchema: object = schemaOf("length")) => {
  const abilities: DeviceReport["abilities"] = [
    {
      id: "sketchpad",
      title: "Sketchpad",
      on,
      tools: [
        { name: "sketch.draw", description: "Draws a line.", readOnly: false, inputSchema },
        { name: "sketch.look", description: "Sees it.", readOnly: true, inputSchema: {} },
      ],
    },
  ];
  Effect.runSync(devices.receiveReport({ device: device.id, abilities }));
};

const DRAW = "device:sketch.draw";
const GUARDIAN = { kind: "guardian" } as SessionActor;
const MEMBER = { kind: "visitor", accountId: "m", email: "member@x.test" } as const;
/** Someone an app is shared with, who is not on the team. */
const VISITOR = { kind: "visitor", accountId: "v", email: "v@x.test" } as const;
const COMMUNITY = { kind: "community", role: "member" } as SessionActor;
const chat = { channel: "webchat", threadId: "chat-1" } as ThreadContext;
const draw = (device?: string, over: Record<string, unknown> = {}, args: object = { length: 3 }) =>
  rome.actionEngine.run(DRAW, args as Record<string, unknown>, {
    initiator: "agent:main",
    actor: GUARDIAN,
    account: device,
    channelContext: chat,
    ...over,
  });
const offered = () =>
  rome.actionRegistry
    .getForAgent(["*"])
    .flatMap(({ config }) => (config.name.startsWith("device:") ? [config.name] : []));
const errorOf = async (result: ReturnType<typeof draw>) => {
  const answer = await result;
  if (answer.status !== "error") throw new Error(JSON.stringify(answer));
  return answer.error;
};

it("offers each tool of a device as an action, with the device's words and schema", async () => {
  const phone = node.signIn();
  report(phone);
  expect(offered()).toEqual([DRAW, "device:sketch.look"]);
  const action = rome.actionRegistry.get(DRAW)!;
  expect(action.inputSchema).toEqual(schemaOf("length"));
  expect(action.config.description).toContain("Draws a line.");
  expect(action.config).toMatchObject({ sideEffects: "write" });
  expect(rome.actionRegistry.get("device:sketch.look")!.config.sideEffects).toBe("read-only");

  phone.answer = () => ({ drawn: true });
  expect(await draw(phone.id)).toEqual({
    status: "ok",
    data: { device: { id: phone.id }, drawn: true },
  });
  names.set(phone.id, "Ann's phone");
  expect(await draw(phone.id)).toMatchObject({
    data: { device: { id: phone.id, name: "Ann's phone" } },
  });
  // A device's own word for something else stays.
  phone.answer = () => ({ device: "a pen" });
  expect(await draw(phone.id)).toEqual({ status: "ok", data: { device: "a pen" } });
  expect(phone.received).toHaveLength(3);
  expect(phone.received[0]).toEqual({ tool: "sketch.draw", args: { length: 3 } });
});

it("gives the path of a file that came with the answer", async () => {
  const mac = node.signIn({
    info: {
      actions: ["system.info", "computer.act"],
      capabilities: [{ id: "computer_use", state: "on", sessionApi: 8 }],
    },
    answer: () => new WithBytes({ windowId: 1 }, Buffer.from("a picture")),
  });
  await Effect.runPromise(devices.list());
  const answer = await rome.actionEngine.run(
    "device:computer.act",
    { session: "s", windowId: 1, action: "click", element: 2, screenshot: true },
    { initiator: "agent:main", actor: GUARDIAN, account: mac.id, channelContext: chat },
  );
  expect(answer).toEqual({
    status: "ok",
    data: { device: { id: mac.id }, windowId: 1, files: [expect.any(String)] },
  });
  const [file] = (answer as { data: { files: string[] } }).data.files;
  expect(await readFile(file, "utf8")).toBe("a picture");
  await rm(dirname(file), { recursive: true });
});

it("gives a tool of two devices one action, which runs on the device named alone", async () => {
  const [one, two] = [node.signIn(), node.signIn()];
  report(one);
  report(two, true, schemaOf("length", "width"));
  expect(offered()).toHaveLength(2);
  expect(actions.connectedServiceOf(DRAW)!.accounts).toEqual(
    expect.arrayContaining([
      { account: one.id, inputSchema: schemaOf("length") },
      { account: two.id, inputSchema: schemaOf("length", "width") },
    ]),
  );
  await draw(two.id);
  expect([one.received.length, two.received.length]).toEqual([0, 1]);
  // The other one is never used in place of the one named.
  two.online = false;
  expect(await errorOf(draw(two.id))).toMatch(/^offline: /);
  expect([one.received.length, two.received.length]).toEqual([0, 1]);
});

it("offers no action for an ability that is off, and a call says why it does not run", async () => {
  const phone = node.signIn();
  report(phone, false);
  expect(offered()).toEqual([]);
  expect(await errorOf(draw(phone.id))).toMatch(/^off: Sketchpad is off on/);
  expect(await errorOf(draw())).toContain("No device has it on now");
  expect(phone.received).toEqual([]);
});

it("runs no call without a device, and lists the devices that have the tool", async () => {
  const phone = node.signIn({ name: "Ann's phone" });
  const other = node.signIn({ name: "Old phone" });
  report(phone);
  report(other, false);
  // One device is no reason to pick it.
  const error = await errorOf(draw());
  expect(error).toContain(`Ann's phone (${phone.id})`);
  expect(error).not.toContain(other.id);
  expect(error).not.toContain("writes from");

  // Nor is the device the guardian writes from, which the agent is told.
  const channelContext = withAskingDevice(chat, other.id);
  expect(await errorOf(draw(undefined, { channelContext }))).toContain(
    `The guardian writes from Old phone (${other.id}).`,
  );
  expect(actions.connectedServiceOf(DRAW, channelContext)!.note).toContain(other.id);
  expect(phone.received).toEqual([]);
});

it("answers why a call did not run, or that its outcome is unknown, and calls once", async () => {
  const phone = node.signIn();
  report(phone);
  expect(await errorOf(draw(phone.id, {}, {}))).toMatch(/^bad_arguments: .*length/);
  expect(await errorOf(draw("gone"))).toMatch(/^no_such_device: .*no device with the id/);
  expect(phone.received).toEqual([]);
  phone.answer = () => CUT_LINE;
  expect(await errorOf(draw(phone.id))).toMatch(/^no_answer: .*It may have run/);
  expect(phone.received).toHaveLength(1);
  phone.answer = () => new DeviceError("no_ink", "The pen is dry.");
  expect(await errorOf(draw(phone.id))).toBe("no_ink: The pen is dry.");
  expect(phone.received).toHaveLength(2);
});

it("runs for the team, and tells no one else which devices there are", async () => {
  const phone = node.signIn();
  report(phone);
  const outside: SessionActor[] = [VISITOR, COMMUNITY, { kind: "anonymous" }];
  for (const actor of outside)
    for (const device of [phone.id, undefined])
      expect(await errorOf(draw(device, { actor }))).toBe(TEAM_REFUSED);
  expect(phone.received).toEqual([]);
  const { inputSchema: _, ...seen } = rome.actionRegistry.get(DRAW)!;
  expect(JSON.stringify([seen, rome.actionRegistry.accountFor(DRAW)])).not.toContain(phone.id);
  const shown = (turn: ToolTurn) => {
    const { actions: agentActions } = romeToolPorts({
      actionRegistry: rome.actionRegistry,
      actionEngine: rome.actionEngine,
      offeredTo: (name, of) => actions.offeredTo(name, of),
    });
    return agentActions.find(
      {
        actions: ["*"],
        actor: () => turn.actor,
        threadContext: () => turn.channelContext,
        tier: () => undefined,
      } as unknown as TurnFacts,
      DRAW,
    );
  };
  for (const actor of outside) expect(await shown({ actor, channelContext: chat })).toBeUndefined();
  // The third is a turn of several members' messages, which acts for no one.
  for (const actor of [GUARDIAN, MEMBER, undefined]) {
    expect(await shown({ actor, channelContext: chat })).toBeDefined();
    expect(await draw(phone.id, { actor })).toMatchObject({ status: "ok" });
  }
  // A routine that no person made, which no chat is behind.
  const fired = { length: 3, __triggerPayload: { at: "now" } };
  await draw(phone.id, { actor: undefined, channelContext: undefined }, fired);
  expect(phone.received).toEqual(Array(4).fill({ tool: "sketch.draw", args: { length: 3 } }));
});

it("shows no card for a routine that names no device, and tells no device's id", async () => {
  const phone = node.signIn();
  report(phone);
  const { refused, text } = await proposeRoutine(rome, DRAW);
  expect(refused).toBe(true);
  expect(text).toContain("system:read_devices");
  expect(text).not.toContain(phone.id);
  expect((await proposeRoutine(rome, DRAW, phone.id)).refused).toBe(false);
});

it("saves a routine only with a device that has the tool", async () => {
  const [phone, off] = [node.signIn(), node.signIn()];
  report(phone);
  report(off, false);
  const routinesRepo = new RoutinesRepository(testDb.db);
  const save = (account?: string) =>
    createRoutine(
      { name: "r", trigger: { type: "manual" }, actionName: DRAW, account, args: { length: 3 } },
      {
        routinesRepo,
        routineEngine: { activate: async () => {}, deactivate: async () => {} } as never,
        actionRegistry: rome.actionRegistry,
        resolveOneOffDate: async (trigger) => trigger,
      },
      { kind: "person" },
    );
  expect(await save()).toMatchObject({ error: expect.stringContaining("names no device") });
  expect(await save(off.id)).toMatchObject({ error: expect.stringContaining("does not have") });
  expect(await save(phone.id)).toMatchObject({ status: "ok" });
  expect(await routinesRepo.findAll()).toMatchObject([{ actionName: DRAW, account: phone.id }]);
});
