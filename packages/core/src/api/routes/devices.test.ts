import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { devicesRoutes } from "./devices.js";
import type { Devices } from "../../devices/devices.js";
import { createDevices } from "../../devices/index.js";
import { createNodeDevicesService } from "../../devices/node-devices.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { DeviceError, startRomeNode, type TestRomeNode } from "../../test/rome-node.js";
import { CallerConfigurationError, DaemonVersionError } from "@rome-os/node-core/client";

/** The routes that read the node service alone. */
const routesOver = (nodeDevices: ReturnType<typeof createNodeDevicesService>) =>
  devicesRoutes({ nodeDevices, devices: {} as Devices });

it("returns device checks without credentials or caching at the HTTP edge", async () => {
  const nodeDevices = createNodeDevicesService(() => ({
    disconnect() {},
    run: rs.fn(),
    listDevices: rs.fn(),
    renameDevice: rs.fn(),
    removeDevice: rs.fn(),
    getDevicesStatus: async () => ({
      connection: "online",
      checkedAt: new Date().toISOString(),
      devices: [
        { id: "mac", name: "Mac", platform: "macos", status: "connected", token: "secret" },
      ],
      token: "secret",
    }),
  }));
  const response = await routesOver(nodeDevices).request("/devices");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.text();
  expect(body).toContain('"connected"');
  expect(body).not.toContain("secret");
  nodeDevices.close();
});

describe("device status failures", () => {
  it("reports a missing daemon without fabricating an empty connected-device count", async () => {
    const service = createNodeDevicesService(() => ({
      disconnect() {},
      run: rs.fn(),
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      getDevicesStatus: async () => null,
    }));
    const response = await routesOver(service).request("/devices");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connection: "not_running", devices: [] });
    service.close();
  });

  it.each([
    [new CallerConfigurationError("not_configured", "secret"), "not_configured"],
    [new DaemonVersionError(), "incompatible"],
    [new Error("private credential path"), "unavailable"],
  ] as const)("reports unavailable counts safely (%s)", async (error, connection) => {
    const nodeDevices = createNodeDevicesService(() => ({
      disconnect() {},
      run: rs.fn(),
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      getDevicesStatus: async () => {
        throw error;
      },
    }));
    expect(await nodeDevices.getStatus()).toMatchObject({ connection, devices: [] });
    nodeDevices.close();
  });

  it("recreates an incompatible client so refresh can see the restarted daemon", async () => {
    const disconnect = rs.fn();
    const getDevicesStatus = rs
      .fn()
      .mockRejectedValueOnce(new DaemonVersionError())
      .mockResolvedValue({
        connection: "stopped",
        checkedAt: new Date().toISOString(),
        devices: [],
      });
    const createClient = rs.fn(() => ({
      disconnect,
      getDevicesStatus,
      run: rs.fn(),
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
    }));
    const service = createNodeDevicesService(createClient);
    expect((await service.getStatus()).connection).toBe("incompatible");
    expect((await service.getStatus()).connection).toBe("stopped");
    expect(createClient).toHaveBeenCalledTimes(2);
    service.close();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });
});

describe("explicit device service startup", () => {
  it("starts only on POST and leaves status reads passive", async () => {
    const start = rs.fn(async () => {});
    const getDevicesStatus = rs.fn(async () => null);
    const service = createNodeDevicesService(
      () => ({
        disconnect() {},
        run: rs.fn(),
        listDevices: rs.fn(),
        renameDevice: rs.fn(),
        removeDevice: rs.fn(),
        getDevicesStatus,
      }),
      start,
    );
    const app = routesOver(service);
    await app.request("/devices");
    await app.request("/devices");
    expect(start).not.toHaveBeenCalled();
    expect((await app.request("/devices/start")).status).toBe(404);
    expect(start).not.toHaveBeenCalled();
    const response = await app.request("/devices/start", { method: "POST" });
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(start).toHaveBeenCalledTimes(1);
    expect(getDevicesStatus).toHaveBeenCalledTimes(2);
    service.close();
  });

  it.each([
    [new CallerConfigurationError("not_configured", "private credential"), 409, "not_configured"],
    [new DaemonVersionError(), 409, "incompatible"],
    [new Error("private credential path"), 503, "start_failed"],
  ] as const)("sanitizes startup failures without retrying (%s)", async (error, status, code) => {
    const start = rs.fn(async () => {
      throw error;
    });
    const service = createNodeDevicesService(
      () => ({
        disconnect() {},
        run: rs.fn(),
        listDevices: rs.fn(),
        renameDevice: rs.fn(),
        removeDevice: rs.fn(),
        getDevicesStatus: async () => null,
      }),
      start,
    );
    const response = await routesOver(service).request("/devices/start", {
      method: "POST",
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: code });
    expect(start).toHaveBeenCalledTimes(1);
    service.close();
  });
});

describe("device list, rename and remove", () => {
  let node: TestRomeNode;
  let testDb: TestDb;
  let app: ReturnType<typeof devicesRoutes>;
  let nodeDevices: ReturnType<typeof createNodeDevicesService>;

  beforeEach(async () => {
    node = await startRomeNode();
    testDb = createTestDb();
    nodeDevices = createNodeDevicesService(node.createClient);
    app = devicesRoutes({
      nodeDevices,
      devices: createDevices({
        db: testDb.db,
        turnOffSyncedData: () => {},
        createClient: node.createClient,
      }),
    });
  });
  afterEach(async () => {
    nodeDevices.close();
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
