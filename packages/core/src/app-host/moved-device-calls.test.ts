// Routines on a phone that signs in again, from the phone's report to the call
// that a fire makes, on a Rome Node whose devices are the test's.

import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import type { Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { systemClock } from "../lib/clock.js";
import { createRoutine } from "../routines/create.js";
import { RoutineEngine } from "../routines/engine.js";
import { changeRoutine } from "../routines/update.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { proposeRoutine } from "../test/propose-routine.js";
import { startRomeNode, type TestDevice, type TestRomeNode } from "../test/rome-node.js";
import { DeviceActions } from "./device-actions.js";
import {
  type DeviceToolDeps,
  registerOlderDeviceActions,
  runOnDeviceTool,
} from "./device-agent-tools.js";
import { moveSavedDeviceCalls } from "./moved-device-calls.js";

let node: TestRomeNode;
let testDb: TestDb;
let rome: TestRome;
let devices: Devices;
let routines: RoutinesRepository;
let engine: RoutineEngine;
/** What each active routine's trigger sets off. */
let triggers: Map<string, () => Promise<void>>;

/** Also what a restart of Rome does. */
async function start() {
  await rome?.cleanup();
  rome = await createTestRome();
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: () => {},
    createClient: node.createClient,
  });
  const guardianOwn = async () => true;
  const actions = new DeviceActions(devices, guardianOwn, () => undefined);
  rome.actionRegistry.provide(actions);
  const deps: DeviceToolDeps = {
    devices,
    romeNode: { state: async () => "online" },
    actions,
    guardianOwn,
  };
  registerOlderDeviceActions(rome.actionRegistry, deps);
  rome.actionRegistry.register(runOnDeviceTool.action(deps));
  triggers = new Map();
  engine = new RoutineEngine(
    routines,
    new RoutineRunsRepository(testDb.db),
    rome.actionEngine,
    0,
    systemClock,
  );
  engine.registerProvider("manual", {
    type: "manual",
    activate: async ({ id }, fire) => void triggers.set(id, () => fire({})),
    deactivate: (id) => void triggers.delete(id),
    stop: () => triggers.clear(),
  });
  await engine.start();
}
beforeEach(async () => {
  node = await startRomeNode();
  testDb = createTestDb();
  routines = new RoutinesRepository(testDb.db);
  await start();
});
afterEach(async () => {
  engine.stop();
  await rome.cleanup();
  await node.close();
  testDb.close();
});

const report = (device: TestDevice, installId: string, signedIn = true) =>
  Effect.runSync(
    devices.receiveReport({
      device: device.id,
      installId,
      abilities: signedIn
        ? [
            {
              id: "sketchpad",
              title: "Sketchpad",
              on: true,
              tools: [{ name: "sketch.draw", description: "", readOnly: false, inputSchema: {} }],
            },
          ]
        : [],
    }),
  );
async function save(device: TestDevice) {
  const id = await routines.create({
    name: "Morning sketch",
    trigger: { type: "manual" },
    actionName: "device:sketch.draw",
    account: device.id,
    args: { length: 3 },
  });
  return id;
}
const move = async () =>
  moveSavedDeviceCalls({ routines, engine }, await Effect.runPromise(devices.list()));
const deviceOf = async (id: string) => (await routines.findById(id))!.account;

it("runs unedited after a sign-out and a new sign-in", async () => {
  const before = node.signIn();
  report(before, "phone");
  const id = await save(before);
  await start();
  report(before, "phone", false);
  node.devices.delete(before.id);
  await move();
  expect(await deviceOf(id)).toBe(before.id);

  const now = node.signIn();
  report(now, "phone");
  await move();
  await triggers.get(id)!();
  expect(now.received).toEqual([{ tool: "sketch.draw", args: { length: 3 } }]);
});

it.each([
  ["core:device_run", "args", "device"],
  ["system:run_on_device", "arguments", "deviceId"],
])("runs unedited when it was saved or changed under the older name %s", async (name, args, device) => {
  const before = node.signIn();
  report(before, "phone");
  const older = { operation: "sketch.draw", [args]: { length: 3 }, [device]: before.id };
  const deps = {
    routinesRepo: routines,
    routines,
    routineEngine: engine as never,
    engine,
    actionRegistry: rome.actionRegistry,
    resolveOneOffDate: async <T>(trigger: T) => trigger,
  };
  const save = (saved: Record<string, unknown>) =>
    createRoutine(
      { name: "Sketch", trigger: { type: "manual" }, actionName: name, args: saved },
      deps,
      { kind: "person" },
    );
  const made = await save(older);
  if (made.status !== "ok") throw new Error(made.error);
  const changed = await save({ ...older, [args]: { length: 1 } });
  if (changed.status !== "ok") throw new Error(changed.error);
  await changeRoutine(deps, changed.data.routineId, { actionName: name, args: older });

  const now = node.signIn();
  report(now, "phone");
  await move();
  for (const { routineId } of [made.data, changed.data]) await triggers.get(routineId)!();
  const drawn = { tool: "sketch.draw", args: { length: 3 } };
  expect(now.received).toEqual([drawn, drawn]);

  // It is refused at once, where each of its runs would be.
  const { [device]: _, ...unnamed } = older;
  expect(await save(unnamed)).toMatchObject({
    status: "error",
    error: expect.stringContaining("names no device"),
  });
  expect((await proposeRoutine(rome, name, undefined, unnamed)).refused).toBe(true);
  expect((await proposeRoutine(rome, name, undefined, older)).refused).toBe(false);
  // What the older name refused, it still does.
  const other = {
    trigger: { type: "manual" },
    name: "Sketch",
    actionName: name,
    args: older,
  } as const;
  expect(await createRoutine({ ...other, account: "p2" }, deps, { kind: "person" })).toMatchObject({
    status: "error",
  });
  for (const wrong of [{ [args]: "length 3" }, { input: { length: 3 } }])
    expect(await save({ ...older, ...wrong })).toMatchObject({ status: "error" });
});

it("follows a phone whose old id is still listed, and a paused one stays paused", async () => {
  const before = node.signIn();
  report(before, "phone");
  const id = await save(before);
  await routines.update(id, { enabled: false });
  await start();
  const now = node.signIn();
  report(now, "phone");
  await move();
  expect(await deviceOf(id)).toBe(now.id);
  expect(triggers.has(id)).toBe(false);
});

it("moves what a stop of Rome left behind, over more than one sign-in", async () => {
  const [first, second, third] = [node.signIn(), node.signIn(), node.signIn()];
  report(first, "phone");
  const id = await save(first);
  report(second, "phone");
  const later = await save(second);
  report(third, "phone");
  await start();
  await move();
  expect([await deviceOf(id), await deviceOf(later)]).toEqual([third.id, third.id]);
});

it("does not follow a removed phone, or swap two phones", async () => {
  const [removed, other] = [node.signIn(), node.signIn()];
  report(removed, "phone");
  report(other, "tablet");
  const [ofRemoved, ofOther] = [await save(removed), await save(other)];
  await Effect.runPromise(devices.remove(removed.id));
  const [again, otherAgain] = [node.signIn(), node.signIn()];
  report(again, "phone");
  report(otherAgain, "tablet");
  await move();
  expect(await deviceOf(ofRemoved)).toBe(removed.id);
  expect(await deviceOf(ofOther)).toBe(otherAgain.id);
});
