import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeClient, createNodeConfig } from "@rome-os/node-core/client";
import { Hono } from "hono";
import { DashboardAccessState } from "../../access/dashboard-access-state.js";
import { requireEntry } from "../../access/require-entry.js";
import {
  runWithSessionActor,
  type SessionActor,
  sessionActorMiddleware,
} from "../../access/session-actor.js";
import { entryStep } from "../../test/entry-step.js";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import {
  COOKIE_NAME,
  createSession,
  createVisitorSession,
  VISITOR_COOKIE_NAME,
} from "../../access/auth.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { DEVICE_INTROS } from "../../device-abilities/intros.js";
import { createDevices } from "../../devices/index.js";
import { startRomeNode } from "../../test/rome-node.js";
import { type DeviceConnectionRoutesDeps, deviceConnectionRoutes } from "./device-connections.js";

const GUARDIAN_COOKIE = `${COOKIE_NAME}=${createSession("guardian-seat")}`;
const ADMIN_COOKIE = `${VISITOR_COOKIE_NAME}=${createVisitorSession("ada", "ada@example.com")}`;
const NOW = Date.parse("2026-11-14T10:20:00Z");

const health = {
  capability: "apple_health",
  title: "Apple Health",
  prefix: "health",
  personal: true,
  operations: [
    { name: "health.stats", access: "read" },
    { name: "health.samples", access: "read" },
  ],
  permission: "unknown",
  live: true,
  feeds: "apple_health",
};
const status = {
  capability: "device",
  title: "Device",
  prefix: "device",
  personal: false,
  operations: [{ name: "device.status", access: "read" }],
  permission: "not_needed",
  live: false,
};

function report(id: string, connections: unknown[]) {
  return { version: 1, device: { id, name: "iPhone", platform: "ios" }, connections };
}

/** The routes of a Rome whose Rome Node does not run, unless given its client. */
function routesOf(
  { db }: TestDb,
  deps: Partial<DeviceConnectionRoutesDeps> = {},
  createClient = () =>
    createNodeClient(createNodeConfig({ directory: join(tmpdir(), "rome-no-node") })),
) {
  return deviceConnectionRoutes({
    devices: createDevices({ db, turnOffSyncedData: () => {}, createClient }),
    ...deps,
  });
}

describe("/device-connections routes", () => {
  let testDb: TestDb;
  let app: Hono;
  let dashboardAccess: DashboardAccessState;
  /** What Rome was asked to post for a capability just connected. */
  let offered: Record<string, unknown>[] = [];

  beforeEach(() => {
    offered = [];
    testDb = createTestDb();
    rs.useFakeTimers({ toFake: ["Date"], now: NOW });
    dashboardAccess = new DashboardAccessState();
    app = new Hono()
      .use(
        "*",
        sessionActorMiddleware(testDb.db),
        requireEntry(dashboardAccess, () => false),
      )
      .route(
        "/",
        routesOf(testDb, {
          connectionIntros: {
            connected: async (account) => {
              offered.push(account as unknown as Record<string, unknown>);
              return "intro";
            },
          },
          language: async () => "zh-CN",
        }),
      );
  });
  afterEach(() => {
    rs.useRealTimers();
    testDb.close();
  });

  const send = (init: RequestInit = {}, cookie: string | null = GUARDIAN_COOKIE) =>
    app.request("/device-connections", {
      ...init,
      headers: {
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  const put = (body: unknown) => send({ method: "PUT", body: JSON.stringify(body) });
  const list = async () =>
    ((await (await send()).json()) as { connections: Record<string, unknown>[] }).connections;

  describe("a capability that just connected", () => {
    const declared = {
      ...health,
      labels: { en: { title: "Apple Health" }, "zh-CN": { title: "健康" } },
      // What the phone's app still declares, which Rome no longer reads.
      suggestion: { id: "apple_health.daily_summary", title: { en: "Daily health summary" } },
      intro: { examples: [{ en: "One" }, { en: "Two" }] },
    };

    it("asks Rome to introduce it in core's own words, once, when it first works on any device", async () => {
      expect((await put(report("dev-1", [{ ...declared, live: false }]))).status).toBe(200);
      expect(offered).toEqual([]);
      await put(report("dev-1", [declared]));
      expect(offered).toEqual([
        {
          kind: "apple_health",
          label: "健康",
          accountKey: "apple_health",
          device: true,
          intro: DEVICE_INTROS.apple_health,
        },
      ]);
      // Working already, here or on another device: nothing again.
      await put(report("dev-1", [declared]));
      await put(report("dev-2", [declared]));
      expect(offered).toHaveLength(1);
    });

    it("says nothing for a capability core has no words for", async () => {
      await put(report("dev-1", [{ ...status, live: true }]));
      expect(offered).toEqual([]);
      expect(await list()).toHaveLength(1);
    });
  });

  it("takes a device's report and lists it with the state computed", async () => {
    const res = await put(report("dev-1", [health, status]));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await list()).toEqual([
      {
        id: "dev-1:apple_health",
        // Its name is Rome Cloud's to give, which no Rome Node reads here.
        device: { id: "dev-1", name: "dev-1", platform: null },
        originId: null,
        capability: "apple_health",
        title: "Apple Health",
        feeds: "apple_health",
        summary: null,
        labels: {},
        icon: null,
        state: "working",
        offBecause: null,
        lastSeenAt: new Date(NOW).toISOString(),
      },
      expect.objectContaining({
        id: "dev-1:device",
        state: "off",
        feeds: null,
      }),
    ]);
  });

  it("answers an older app's report as it always has", async () => {
    const denied = { ...status, permission: "denied", live: true };
    const res = await put(report("dev-1", [status, health, { ...denied, capability: "camera" }]));
    const same = {
      device: { id: "dev-1", name: "iPhone", platform: "ios" },
      originId: null,
      summary: null,
      labels: {},
      icon: null,
      lastSeenAt: new Date(NOW).toISOString(),
    };
    expect(await res.json()).toEqual({
      connections: [
        { ...health, ...same, id: "dev-1:apple_health", state: "working" },
        {
          ...denied,
          ...same,
          capability: "camera",
          id: "dev-1:camera",
          feeds: null,
          state: "broken",
        },
        { ...status, ...same, id: "dev-1:device", feeds: null, state: "off" },
      ],
    });
  });

  it("hands Rome's devices the tools a phone reports, with all it says of them", async () => {
    const devices = createDevices({
      db: testDb.db,
      turnOffSyncedData: () => {},
      createClient: () => {
        throw new Error("a report asks no one");
      },
    });
    const actor: SessionActor = { kind: "guardian", userId: "guardian-seat", via: "cookie" };
    const routes = new Hono()
      .use("*", (_c, next) => runWithSessionActor(actor, next), entryStep())
      .route("/", routesOf(testDb, { devices }));
    const input = { type: "object", properties: { days: { type: "integer" } } };
    const stats = {
      name: "health.stats",
      access: "read",
      description: "Totals by day.",
      input,
      examples: [{ days: 7 }],
    };
    await routes.request("/device-connections", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        report("dev-1", [
          { ...health, operations: [stats, { name: "health.log", access: "write" }] },
          { ...status, live: true, permission: "denied" },
        ]),
      ),
    });
    expect(Effect.runSync(devices.tools())).toEqual([
      {
        name: "health.stats",
        description: "Totals by day.",
        readOnly: true,
        ability: "apple_health",
        devices: [{ device: "dev-1", inputSchema: { ...input, examples: [{ days: 7 }] } }],
      },
      {
        name: "health.log",
        description: "",
        readOnly: false,
        ability: "apple_health",
        devices: [{ device: "dev-1", inputSchema: { type: "object" } }],
      },
    ]);
  });

  it("keeps which app install reports, and the icon it names", async () => {
    const body = report("dev-1", [{ ...health, icon: "heart" }]);
    const res = await put({ ...body, device: { ...body.device, originId: "install-1" } });
    const said = { originId: "install-1", icon: "heart" };
    expect(await res.json()).toEqual({ connections: [expect.objectContaining(said)] });
    expect(await list()).toEqual([expect.objectContaining(said)]);
  });

  it("keeps the words a device declares for its card, in each language it has them", async () => {
    const labels = { en: { title: "Apple Health" }, "zh-CN": { title: "Apple 健康" } };
    await put(
      report("dev-1", [{ ...health, summary: "Reads the Health data you allow.", labels }]),
    );
    expect(await list()).toEqual([
      expect.objectContaining({ summary: "Reads the Health data you allow.", labels }),
    ]);
    const tooMany = Object.fromEntries(
      ["en", "fr", "de", "es", "it", "ja", "ko", "pt", "ru"].map((l) => [l, { title: "x" }]),
    );
    expect((await put(report("dev-1", [{ ...health, labels: tooMany }]))).status).toBe(400);
  });

  it("replaces only the reporting device's rows, and is the same when sent twice", async () => {
    await put(report("dev-1", [health, status]));
    await put(report("dev-2", [health]));
    rs.setSystemTime(NOW + 60_000);
    const body = report("dev-1", [{ ...health, permission: "denied" }]);
    await put(body);
    await put(body);
    const rows = await list();
    expect(rows.map((row) => [row.id, row.state, row.lastSeenAt])).toEqual([
      ["dev-1:apple_health", "off", new Date(NOW + 60_000).toISOString()],
      ["dev-2:apple_health", "working", new Date(NOW).toISOString()],
    ]);
    // An empty list removes every row of that device.
    await put(report("dev-1", []));
    expect((await list()).map((row) => row.id)).toEqual(["dev-2:apple_health"]);
  });

  it("lists the devices Rome Cloud has, under the names it has", async () => {
    const node = await startRomeNode();
    try {
      const phone = node.signIn({ name: "Ray's phone", online: false });
      const actor: SessionActor = { kind: "guardian", userId: "guardian-seat", via: "cookie" };
      const routes = new Hono()
        .use("*", (_c, next) => runWithSessionActor(actor, next), entryStep())
        .route("/", routesOf(testDb, {}, node.createClient));
      const reported = await routes.request("/device-connections", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(report(phone.id, [health])),
      });
      expect(reported.status).toBe(200);
      await put(report("removed-elsewhere", [health]));
      // Rome Cloud is asked after that report, and does not have the device.
      rs.setSystemTime(NOW + 1);
      expect(await (await routes.request("/device-connections")).json()).toEqual({
        connections: [
          expect.objectContaining({
            device: { id: phone.id, name: "Ray's phone", platform: "ios" },
            state: "working",
          }),
        ],
      });
    } finally {
      await node.close();
    }
  });

  it("refuses a caller without the guardian's cookie session", async () => {
    expect((await send({}, null)).status).toBe(401);
    const actor: SessionActor = { kind: "guardian", userId: "guardian-seat", via: "loopback" };
    const loopback = new Hono()
      .use("*", (_c, next) => runWithSessionActor(actor, next), entryStep())
      .route("/", routesOf(testDb));
    expect((await loopback.request("/device-connections")).status).toBe(403);
  });

  it("lets a dashboard admin read the guardian's devices, never report one", async () => {
    await put(report("dev-1", [health]));
    dashboardAccess.setCloudEmailAccess(["ada@example.com"]);

    const listed = await send({}, ADMIN_COOKIE);
    expect(listed.status).toBe(200);
    const reported = await send(
      { method: "PUT", body: JSON.stringify(report("dev-ada", [health])) },
      ADMIN_COOKIE,
    );
    expect(reported.status).toBe(403);
    expect((await list()).map((row) => row.id)).toEqual(["dev-1:apple_health"]);
  });

  it("refuses a report that is not JSON, too large, or out of shape", async () => {
    expect(
      (await send({ method: "PUT", body: "{}", headers: { "content-type": "text/plain" } })).status,
    ).toBe(415);
    expect((await send({ method: "PUT", body: "x".repeat(70 * 1024) })).status).toBe(413);
    expect((await send({ method: "PUT", body: "{" })).status).toBe(400);
    for (const bad of [
      report("dev-1", [{ ...health, capability: "Apple Health" }]),
      report("dev-1", [health, health]),
      report("dev-1", [{ ...health, permission: "maybe" }]),
      { ...report("dev-1", []), version: 2 },
    ]) {
      const res = await put(bad);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("bad_report");
    }
    expect(await list()).toEqual([]);
  });
});
