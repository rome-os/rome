import { CallerConfigurationError, DaemonVersionError } from "@rome-os/node-core/client";
import { describe, expect, it, rs } from "@rstest/core";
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
