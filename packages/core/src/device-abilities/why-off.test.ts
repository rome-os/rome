// What people and agents read about an ability that is off, made from the
// phone's own report: each text names the one step that helps.

import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { Hono } from "hono";
import { runWithSessionActor, type SessionActor } from "../access/session-actor.js";
import { deviceReportOf, phoneReportSchema } from "../api/phone-report.js";
import { deviceConnectionRoutes } from "../api/routes/device-connections.js";
import { readDevices } from "../app-host/device-agent-tools.js";
import { DeviceActions } from "../app-host/device-actions.js";
import { connectServiceTools } from "../core/connect-service-tool.js";
import { createRomeNodeService } from "../desktops/rome-node-service.js";
import type { Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { connectionPointer, withNextStep } from "../personal-data/connection-pointer.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { entryStep } from "../test/entry-step.js";
import { startRomeNode, type TestRomeNode } from "../test/rome-node.js";

let node: TestRomeNode;
let testDb: TestDb;
let devices: Devices;
beforeEach(async () => {
  node = await startRomeNode();
  testDb = createTestDb();
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: () => {},
    createClient: node.createClient,
  });
});
afterEach(async () => {
  await node.close();
  testDb.close();
});

/** Every text about the Calendar of a phone that reports this of it. */
async function textsFor(permission: string, live = false) {
  const phone = node.signIn({ name: "iPhone" });
  const calendar = {
    capability: "apple_calendar",
    title: "Calendar",
    prefix: "calendar",
    personal: true,
    operations: [{ name: "calendar.events", access: "read" }],
    permission,
    live,
    feeds: "apple_calendar",
    summary: "Rome reads your calendars.",
  };
  const report = phoneReportSchema.parse({
    version: 1,
    device: { id: phone.id, originId: "install-1" },
    connections: [calendar],
  });
  Effect.runSync(devices.receiveReport(deviceReportOf(report)));

  const guardianOwn = async () => true;
  const actions = new DeviceActions(devices, guardianOwn, () => undefined);
  const called = await actions.call("calendar.events", phone.id, {});
  const deps = {
    devices,
    romeNode: createRomeNodeService(node.createClient),
    actions,
    guardianOwn,
  };
  const read = await readDevices.action(deps).execute({});
  const listed = await Effect.runPromise(devices.list());
  const connect = async (widgets: "card" | "plain_text", language: string) => {
    const [tool] = connectServiceTools({
      widgets,
      hasSpeaker: true,
      devices: async () => listed,
      language: async () => language,
    });
    return (await tool!.handler({ kind: "apple_calendar" })).content[0]!.text;
  };
  const actor: SessionActor = { kind: "guardian", userId: "guardian-seat", via: "cookie" };
  const page = await new Hono()
    .use("*", (_c, next) => runWithSessionActor(actor, next), entryStep())
    .route("/", deviceConnectionRoutes({ devices }))
    .request("/device-connections");
  expect(phone.received).toEqual([]);
  return {
    offBecause: listed[0]!.abilities[0]!.offBecause,
    page: (await page.json()).connections[0].offBecause,
    texts: {
      call: JSON.stringify(called),
      read: JSON.stringify(read),
      hint: withNextStep(connectionPointer("apple_calendar", listed)).next,
      card: await connect("card", "en"),
      message: await connect("plain_text", "en"),
    },
    chineseCard: await connect("card", "zh-CN"),
  };
}

it("names the phone's settings alone when its system denies the calendar", async () => {
  // iOS denies it with the switch on, which the phone reports as not live.
  const { offBecause, page, texts, chineseCard } = await textsFor("denied");
  expect([offBecause, page]).toEqual(["not_allowed", "not_allowed"]);
  expect(texts.read).toContain('"personal":true');
  for (const text of Object.values(texts)) {
    expect(text).toMatch(/settings/);
    expect(text).not.toMatch(/turns? (it |on )/i);
  }
  expect(chineseCard).toContain("请先在该设备的系统设置里允许");
});

it("names the switch alone when only the switch is off", async () => {
  const { offBecause, page, texts } = await textsFor("granted");
  expect([offBecause, page]).toEqual(["switched_off", "switched_off"]);
  for (const text of Object.values(texts)) expect(text).not.toMatch(/settings|system does not/);
  for (const text of [texts.call, texts.read, texts.hint, texts.message])
    expect(text).toContain("Rome app");
});
