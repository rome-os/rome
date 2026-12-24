import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { devicesRoutes } from "./devices.js";
import { devicesStatusSchema } from "@rome/api-types/devices";
import { describedDevices } from "../../device-abilities/described-devices.js";
import type { Devices } from "../../devices/devices.js";
import { createDevices } from "../../devices/index.js";
import { createRomeNodeService, type RomeNodeService } from "../../desktops/rome-node-service.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { DeviceError, startRomeNode, type TestRomeNode } from "../../test/rome-node.js";
import { CallerConfigurationError } from "@rome-os/node-core/client";

describe("starting Rome Node", () => {
  const startWith = (start: RomeNodeService["start"]) =>
    devicesRoutes({
      devices: {} as Devices,
      describedDevices: { last: () => [], read: async () => [] },
      romeNode: { state: async () => "not_running", start },
    });

  it("starts only on POST", async () => {
    const start = rs.fn(async () => null);
    const app = startWith(start);
    expect((await app.request("/devices/start")).status).toBe(404);
    expect(start).not.toHaveBeenCalled();
    const response = await app.request("/devices/start", { method: "POST" });
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["not_configured", 409],
    ["incompatible", 409],
    ["start_failed", 503],
  ] as const)("answers why it did not start (%s)", async (error, status) => {
    const response = await startWith(async () => error).request("/devices/start", {
      method: "POST",
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });
});

describe("device list, rename and remove", () => {
  let node: TestRomeNode;
  let testDb: TestDb;
  let app: ReturnType<typeof devicesRoutes>;

  beforeEach(async () => {
    node = await startRomeNode();
    testDb = createTestDb();
    const devices = createDevices({
      db: testDb.db,
      turnOffSyncedData: () => {},
      createClient: node.createClient,
    });
    app = devicesRoutes({
      romeNode: createRomeNodeService(node.createClient),
      devices,
      describedDevices: describedDevices(devices, () => {}),
    });
  });
  afterEach(async () => {
    await node.close();
    testDb.close();
  });

  const rename = (id: string, name: unknown) =>
    app.request(`/devices/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
  const remove = (id: string) => app.request(`/devices/${id}`, { method: "DELETE" });
  const answerOf = async (response: Response) => [response.status, await response.json()];

  it("shows who is online, when each was last seen, what keeps one from working, and which needs an update", async () => {
    const mac = node.signIn({
      name: "Mac",
      platform: "macos",
      info: {
        actions: ["system.info", "exec"],
        audit: { state: "unavailable", message: "secret" },
      },
    });
    const phone = node.signIn({
      name: "Phone",
      online: false,
      lastUsedAt: "2026-12-20T08:00:00.000Z",
    });
    const fresh = node.signIn({ name: "New phone", online: false });
    const response = await app.request("/devices");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).not.toContain("secret");
    const status = devicesStatusSchema.parse(JSON.parse(text));
    expect(status.connection).toBe("online");
    expect(status.devices).toEqual([
      {
        id: mac.id,
        name: "Mac",
        platform: "macos",
        status: "connected",
        // Rome just asked it what it lets Rome do.
        lastSeenAt: expect.any(String),
        problem: expect.any(String),
        // It cannot list folders.
        needsUpdate: true,
      },
      {
        id: phone.id,
        name: "Phone",
        platform: "ios",
        status: "not_connected",
        lastSeenAt: "2026-12-20T08:00:00.000Z",
      },
      { id: fresh.id, name: "New phone", platform: "ios", status: "not_connected" },
    ]);
  });

  it("shows the devices as last read while one of them does not answer", async () => {
    const mac = node.signIn({ name: "Mac", platform: "macos" });
    const before = await (await app.request("/devices")).json();
    expect(before.devices).toMatchObject([{ id: mac.id, status: "connected" }]);
    mac.silent = true;
    const reading = Promise.resolve(app.request("/devices"));
    let ended = false;
    void reading.then(() => (ended = true));
    const last = await app.request("/devices/last");
    expect(last.headers.get("cache-control")).toBe("no-store");
    expect(await last.json()).toEqual({ devices: before.devices });
    expect(ended).toBe(false);
    await reading;
  });

  it("says that the service is unavailable, not that there is no device, when Rome Cloud is down from the start", async () => {
    node.signIn();
    node.cloud = "down";
    expect(await answerOf(await app.request("/devices"))).toEqual([
      200,
      { connection: "unavailable", devices: [] },
    ]);
  });

  it("lists each device's name and platform, also while Rome Cloud is down", async () => {
    const phone = node.signIn({ name: "Ray's phone", platform: "ios", online: false });
    const mac = node.signIn({ name: "Mac", platform: "macos" });
    const devices = [
      { id: phone.id, name: "Ray's phone", platform: "ios" },
      { id: mac.id, name: "Mac", platform: "macos" },
    ];
    const response = await app.request("/devices/list");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await answerOf(response)).toEqual([200, { devices }]);
    node.cloud = "down";
    expect(await answerOf(await app.request("/devices/list"))).toEqual([200, { devices }]);
  });

  it("renames the device in Rome Cloud and answers 204", async () => {
    const mac = node.signIn({ name: "Mac", platform: "macos", online: false });
    const response = await rename(mac.id, "Build server");
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(node.devices.get(mac.id)?.name).toBe("Build server");
  });

  it("refuses a name that is no string, or that Rome Cloud does not take", async () => {
    const mac = node.signIn({ name: "Mac" });
    const refused = [400, { error: "invalid_device_name" }];
    expect(await answerOf(await rename(mac.id, 3))).toEqual(refused);
    expect(await answerOf(await rename(mac.id, "x".repeat(81)))).toEqual(refused);
    expect(node.devices.get(mac.id)?.name).toBe("Mac");
  });

  it("removes the device from Rome Cloud and answers 204", async () => {
    const mac = node.signIn({ online: false });
    const response = await remove(mac.id);
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(node.devices.size).toBe(0);
  });

  it("answers 404 for a device the account does not have", async () => {
    const missing = [404, { error: "device_not_found" }];
    const id = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    expect(await answerOf(await rename(id, "Mac"))).toEqual(missing);
    expect(await answerOf(await remove(id))).toEqual(missing);
    expect(await answerOf(await remove("not-an-id"))).toEqual(missing);
  });

  it.each(["down", "signed out"] as const)("answers 503 while Rome Cloud is %s", async (cloud) => {
    const mac = node.signIn();
    node.cloud = cloud;
    const unavailable = [503, { error: "unavailable" }];
    expect(await answerOf(await rename(mac.id, "Mac"))).toEqual(unavailable);
    expect(await answerOf(await remove(mac.id))).toEqual(unavailable);
    expect(node.devices.size).toBe(1);
  });

  const COMPUTER = { actions: ["system.info", "exec", "fs.list", "fs.mkdir"] };
  const signInMac = (answer: () => unknown) =>
    node.signIn({ name: "Mac", platform: "macos", info: COMPUTER, answer });
  const makeFolder = (id: string, body: unknown) =>
    app.request(`/devices/${id}/folders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("lists a folder of a computer uncached, and its home folder without a path", async () => {
    const folder = {
      path: "/Users/ray/code",
      parent: "/Users/ray",
      entries: [{ name: "rome", type: "dir" }],
      truncated: false,
    };
    const mac = signInMac(() => folder);
    const response = await app.request(`/devices/${mac.id}/files?path=%2FUsers%2Fray%2Fcode`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await answerOf(response)).toEqual([200, folder]);
    await app.request(`/devices/${mac.id}/files`);
    expect(mac.received).toEqual([
      { tool: "fs.list", args: { path: "/Users/ray/code" } },
      { tool: "fs.list", args: {} },
    ]);
  });

  it("leaves dot entries out unless asked, then marks each entry", async () => {
    const mac = signInMac(() => ({
      path: "/Users/ray",
      parent: "/Users",
      entries: [
        { name: ".config", type: "dir" },
        { name: "code", type: "dir" },
        { name: ".zshrc", type: "file" },
      ],
      truncated: false,
    }));
    const entriesAt = async (query: string) =>
      (await (await app.request(`/devices/${mac.id}/files${query}`)).json()).entries;
    expect(await entriesAt("")).toEqual([{ name: "code", type: "dir" }]);
    expect(await entriesAt("?includeHidden=1")).toEqual([
      { name: ".config", type: "dir", hidden: true },
      { name: "code", type: "dir", hidden: false },
      { name: ".zshrc", type: "file", hidden: true },
    ]);
  });

  it("creates a folder and answers its path", async () => {
    const mac = signInMac(() => ({ path: "/Users/ray/code/notes" }));
    const body = { parent: "/Users/ray/code", name: "notes" };
    expect(await answerOf(await makeFolder(mac.id, body))).toEqual([
      201,
      { path: "/Users/ray/code/notes" },
    ]);
    expect(mac.received).toEqual([{ tool: "fs.mkdir", args: body }]);
  });

  it.each([
    { parent: "/a", name: "x/y" },
    { parent: "/a", name: "x\\y" },
    { parent: "/a", name: ".." },
    { parent: "/a", name: " padded " },
    { parent: "", name: "x" },
    null,
  ])("refuses to create %j without contacting the device", async (body) => {
    const mac = signInMac(() => ({}));
    expect(await answerOf(await makeFolder(mac.id, body))).toEqual([
      400,
      { error: "invalid_name" },
    ]);
    expect(mac.received).toEqual([]);
  });

  it.each([
    ["not_found", 404, "not_found"],
    ["not_a_directory", 400, "not_a_directory"],
    ["permission_denied", 403, "permission_denied"],
    ["unsupported_action", 409, "upgrade_required"],
    ["fs_failed", 503, "unavailable"],
    ["already_exists", 409, "already_exists"],
    ["invalid_args", 400, "invalid_name"],
  ] as const)("answers the device's error %s without its words", async (code, status, error) => {
    const mac = signInMac(() => new DeviceError(code, "private detail"));
    expect(await answerOf(await makeFolder(mac.id, { parent: "/a", name: "b" }))).toEqual([
      status,
      { error },
    ]);
    if (code === "already_exists" || code === "invalid_args") return;
    expect(await answerOf(await app.request(`/devices/${mac.id}/files`))).toEqual([
      status,
      { error },
    ]);
  });
});
