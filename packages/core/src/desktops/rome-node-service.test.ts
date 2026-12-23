import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallerConfigurationError, DaemonVersionError } from "@rome-os/node-core/client";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { createDevices } from "../devices/index.js";
import { createTestDb } from "../test/db.js";
import { createRomeNodeService } from "./rome-node-service.js";

const failures = [
  [new CallerConfigurationError("not_configured", "secret"), "not_configured"],
  [new DaemonVersionError(), "incompatible"],
] as const;

describe("the state of Rome Node", () => {
  const stateWhen = (getDevicesStatus: () => Promise<null>) =>
    createRomeNodeService(() => ({ disconnect() {}, getDevicesStatus })).state();

  it("is not_running without one, and reading it starts none", async () => {
    const start = rs.fn(async () => {});
    const service = createRomeNodeService(
      () => ({ disconnect() {}, getDevicesStatus: async () => null }),
      start,
      async () => true,
    );
    expect(await service.state()).toBe("not_running");
    expect(start).not.toHaveBeenCalled();
  });

  it.each([
    ...failures,
    [new Error("private path"), "unavailable"],
  ] as const)("says why it cannot be used (%s)", async (error, state) => {
    expect(await stateWhen(() => Promise.reject(error))).toBe(state);
  });

  it("sees a Rome Node that was restarted with this version", async () => {
    // As the real client: once incompatible, it stays so.
    let restarted = false;
    const service = createRomeNodeService(() => {
      const works = restarted;
      return {
        disconnect() {},
        getDevicesStatus: async () => {
          if (!works) throw new DaemonVersionError();
          return { connection: "stopped", checkedAt: new Date().toISOString(), devices: [] };
        },
      };
    });
    expect(await service.state()).toBe("incompatible");
    restarted = true;
    expect(await service.state()).toBe("stopped");
  });
});

describe("starting Rome Node", () => {
  it.each([
    ...failures,
    [new Error("private path"), "start_failed"],
  ] as const)("says why it did not start, and tries once (%s)", async (error, code) => {
    const start = rs.fn(() => Promise.reject(error));
    const service = createRomeNodeService(undefined, start);
    expect(await service.start()).toBe(code);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("a Rome that is not linked to Rome Cloud", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "rome-not-linked-"));
    rs.stubEnv("ROME_NODE_CONFIG_DIR", directory);
  });
  afterEach(async () => {
    rs.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("is told apart from a stopped Rome Node, by its state and by a call", async () => {
    expect(await createRomeNodeService().state()).toBe("not_configured");
    const testDb = createTestDb();
    const devices = createDevices({ db: testDb.db, turnOffSyncedData: () => {} });
    const call = devices.callTool({ device: "phone", tool: "sketch.draw", args: {} });
    expect(await Effect.runPromise(Effect.flip(call))).toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("not linked to Rome Cloud"),
    });
    testDb.close();
  });
});
