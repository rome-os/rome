import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { devicesRoutes } from "./devices.js";
import type { Devices } from "../../devices/devices.js";
import { createDevices } from "../../devices/index.js";
import { createNodeDevicesService } from "../../devices/node-devices.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { startRomeNode, type TestRomeNode } from "../../test/rome-node.js";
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

describe("device folder listing", () => {
  const folder = {
    path: "/Users/ray/code",
    parent: "/Users/ray",
    entries: [{ name: "rome", type: "dir" }],
    truncated: false,
  };

  it("runs fs.list with the path and returns the folder uncached", async () => {
    const run = rs.fn(async () => ({
      type: "response" as const,
      ok: true as const,
      result: folder,
    }));
    const service = createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: async () => null,
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      run,
    }));
    const app = routesOver(service);
    const response = await app.request("/devices/mac/files?path=%2FUsers%2Fray%2Fcode");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(folder);
    expect(run).toHaveBeenCalledWith("mac", "fs.list", { path: "/Users/ray/code" });
    await app.request("/devices/mac/files");
    expect(run).toHaveBeenLastCalledWith("mac", "fs.list", {});
    service.close();
  });

  it.each([
    ["unsupported_action", 409, "upgrade_required"],
    ["target_unavailable", 503, "offline"],
    ["not_found", 404, "not_found"],
    ["not_a_directory", 400, "not_a_directory"],
    ["permission_denied", 403, "permission_denied"],
    ["unknown_outcome", 503, "unavailable"],
  ] as const)("maps the device error %s", async (code, status, error) => {
    const service = createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: async () => null,
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      run: async () => ({
        type: "response" as const,
        ok: false as const,
        error: { code, message: "private detail" },
      }),
    }));
    const response = await routesOver(service).request("/devices/mac/files");
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    service.close();
  });

  it("reports a malformed reply or a client failure as unavailable", async () => {
    const malformed = createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: async () => null,
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      run: async () => ({ type: "response" as const, ok: true as const, result: { path: 1 } }),
    }));
    expect(await malformed.listFiles("mac")).toEqual({ ok: false, code: "unavailable" });
    malformed.close();
    const failing = createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: async () => null,
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      run: async () => {
        throw new CallerConfigurationError("not_configured", "secret");
      },
    }));
    expect(await failing.listFiles("mac")).toEqual({ ok: false, code: "unavailable" });
    failing.close();
  });
});

describe("hidden entries", () => {
  const service = (entries: { name: string; type: string }[]) =>
    createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: async () => null,
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      run: async () => ({
        type: "response" as const,
        ok: true as const,
        result: { path: "/Users/ray", parent: "/Users", entries, truncated: false },
      }),
    }));

  it("leaves dot entries out unless asked, then marks each entry", async () => {
    const nodeDevices = service([
      { name: ".config", type: "dir" },
      { name: "code", type: "dir" },
      { name: ".zshrc", type: "file" },
    ]);
    const app = routesOver(nodeDevices);
    const plain = await (await app.request("/devices/mac/files")).json();
    expect(plain.entries).toEqual([{ name: "code", type: "dir" }]);
    const all = await (await app.request("/devices/mac/files?includeHidden=1")).json();
    expect(all.entries).toEqual([
      { name: ".config", type: "dir", hidden: true },
      { name: "code", type: "dir", hidden: false },
      { name: ".zshrc", type: "file", hidden: true },
    ]);
    nodeDevices.close();
  });
});

describe("new device folder", () => {
  const serviceFor = (run: (...args: unknown[]) => Promise<unknown>) =>
    createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: async () => null,
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      run: run as never,
    }));
  const post = (app: ReturnType<typeof devicesRoutes>, body: unknown) =>
    app.request("/devices/mac/folders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("runs fs.mkdir in the parent and returns the new path", async () => {
    const run = rs.fn(async () => ({
      type: "response" as const,
      ok: true as const,
      result: { path: "/Users/ray/code/notes" },
    }));
    const nodeDevices = serviceFor(run);
    const response = await post(routesOver(nodeDevices), {
      parent: "/Users/ray/code",
      name: "notes",
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ path: "/Users/ray/code/notes" });
    expect(run).toHaveBeenCalledWith("mac", "fs.mkdir", {
      parent: "/Users/ray/code",
      name: "notes",
    });
    nodeDevices.close();
  });

  it.each([
    { parent: "/a", name: "x/y" },
    { parent: "/a", name: "x\\y" },
    { parent: "/a", name: ".." },
    { parent: "/a", name: " padded " },
    { parent: "", name: "x" },
    null,
  ])("refuses %j without contacting the device", async (body) => {
    const run = rs.fn();
    const nodeDevices = serviceFor(run);
    const response = await post(routesOver(nodeDevices), body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_name" });
    expect(run).not.toHaveBeenCalled();
    nodeDevices.close();
  });

  it.each([
    ["already_exists", 409, "already_exists"],
    ["unsupported_action", 409, "upgrade_required"],
    ["target_unavailable", 503, "offline"],
    ["permission_denied", 403, "permission_denied"],
    ["invalid_args", 400, "invalid_name"],
    ["fs_failed", 503, "unavailable"],
  ] as const)("maps the device error %s", async (code, status, error) => {
    const nodeDevices = serviceFor(async () => ({
      type: "response" as const,
      ok: false as const,
      error: { code, message: "private detail" },
    }));
    const response = await post(routesOver(nodeDevices), { parent: "/a", name: "b" });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    nodeDevices.close();
  });
});

describe("device list for the folder picker", () => {
  it("reads Cloud's list without probing any device", async () => {
    const getDevicesStatus = rs.fn();
    const service = createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus,
      run: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      listDevices: async () => ({
        items: [
          { id: "mac", device_name: "macbook", platform: "macos", token: "secret" },
          { id: "pc", platform: 3 },
        ],
      }),
    }));
    expect(await service.listDevices()).toEqual({
      devices: [
        { id: "mac", name: "macbook", platform: "macos" },
        { id: "pc", name: "pc", platform: null },
      ],
    });
    expect(getDevicesStatus).not.toHaveBeenCalled();
    service.close();
  });

  it("answers null when the caller cannot reach the list", async () => {
    const service = createNodeDevicesService(() => ({
      disconnect() {},
      getDevicesStatus: rs.fn(),
      run: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      listDevices: async () => {
        throw new CallerConfigurationError("not_configured", "secret");
      },
    }));
    expect(await service.listDevices()).toBeNull();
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
});
