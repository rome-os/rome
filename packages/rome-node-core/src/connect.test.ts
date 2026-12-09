import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutor } from "./executor.js";
import * as executorModule from "./executor.js" with { rstest: "importActual" };
import { connectHost } from "./connect.js";
import { CloudError } from "./cloud.js";
import * as cloudModule from "./cloud.js" with { rstest: "importActual" };
import type { GatewayClientOptions } from "./client.js";

/** Records nothing. Tests of the audit log itself use a real AuditStore. */
const noAudit = {
  hint: "",
  start: async () => 1,
  end: () => {},
  host: () => {},
  status: async () => ({ state: "ok" as const }),
};

const mocks = rs.hoisted(() => ({
  read: rs.fn(),
  write: rs.fn(),
  login: rs.fn(),
  config: rs.fn(),
  remove: rs.fn(),
  connect: rs.fn(),
}));
rs.mock("./cloud.js", () => ({
  ...cloudModule,
  gatewayConfig: mocks.config,
  cloudRequest: async () => ({ items: [] }),
}));
rs.mock("./executor.js", () => ({
  ...executorModule,
  createExecutor: rs.fn(executorModule.createExecutor),
}));
rs.mock("./client.js", () => ({ connectGateway: mocks.connect }));

function runHost(signal: AbortSignal, computerUseLocale?: () => string) {
  return connectHost({
    cloudUrl: saved.cloudUrl,
    name: "Test",
    signal,
    credentials: { load: mocks.read, save: mocks.write, clear: mocks.remove },
    authorize: mocks.login,
    audit: noAudit,
    computerUseLocale,
  });
}

const saved = {
  cloudUrl: "https://cloud.example",
  token: `romedev_${"a".repeat(43)}`,
  deviceId: "saved-device",
  name: "Saved computer",
};
let home: string;
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "rome-connect-home-"));
  rs.stubEnv("HOME", home);
  rs.stubEnv("ROME_NODE_COMPUTER_USE_HELPER", join(home, "missing.app"));
});
afterAll(async () => {
  rs.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
beforeEach(() => {
  rs.clearAllMocks();
  rs.useFakeTimers();
  mocks.read.mockResolvedValue(saved);
  mocks.write.mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue(undefined);
  mocks.login.mockResolvedValue({ ...saved, deviceId: "new-device" });
  mocks.config.mockResolvedValue("wss://gateway.example/connect");
  mocks.connect.mockImplementation((options: GatewayClientOptions) => {
    queueMicrotask(() => options.onStatus?.("superseded"));
    return { stop: rs.fn(), send: rs.fn(), sendFrame: rs.fn() };
  });
});
afterEach(() => {
  rs.useRealTimers();
});

describe("executor credential lifecycle", () => {
  it("reuses a valid stored identity without browser authorization", async () => {
    await expect(runHost(new AbortController().signal)).rejects.toThrow("replaced");
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.connect.mock.calls[0][0].getToken()).toBe(saved.token);
  });
  it("forwards the locale getter to the executor without resolving it at connect time", async () => {
    const computerUseLocale = rs.fn(() => "ja");
    await expect(runHost(new AbortController().signal, computerUseLocale)).rejects.toThrow(
      "replaced",
    );
    expect(rs.mocked(createExecutor).mock.calls[0][6]?.computerUseLocale).toBe(computerUseLocale);
    expect(computerUseLocale).not.toHaveBeenCalled();
  });
  it("passes the notification handler to the Gateway connection", async () => {
    const onNotification = rs.fn();
    await expect(
      connectHost({
        cloudUrl: saved.cloudUrl,
        name: "Test",
        signal: new AbortController().signal,
        credentials: { load: mocks.read, save: mocks.write, clear: mocks.remove },
        authorize: mocks.login,
        audit: noAudit,
        onNotification,
      }),
    ).rejects.toThrow("replaced");
    expect(mocks.connect.mock.calls[0][0].onNotification).toBe(onNotification);
  });
  it("reuses a stored Rome desktop session as the device identity", async () => {
    const desktop = { ...saved, token: `romemob_${"b".repeat(43)}` };
    mocks.read.mockResolvedValue(desktop);
    await expect(runHost(new AbortController().signal)).rejects.toThrow("replaced");
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.connect.mock.calls[0][0].getToken()).toBe(desktop.token);
  });
  it.each([
    null,
    { token: "malformed" },
  ])("authorizes missing or malformed credentials", async (stored) => {
    mocks.read.mockResolvedValue(stored);
    await expect(runHost(new AbortController().signal)).rejects.toThrow("replaced");
    expect(mocks.login).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });
  it("reauthorizes only confirmed-invalid credentials on explicit startup", async () => {
    mocks.config.mockRejectedValueOnce(new CloudError("invalid_device_session"));
    await expect(runHost(new AbortController().signal)).rejects.toThrow("replaced");
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    expect(mocks.login).toHaveBeenCalledTimes(1);
  });
  it("preserves credentials during temporary failure and cancels retry on shutdown", async () => {
    rs.useRealTimers();
    mocks.config.mockRejectedValue(new CloudError("cloud_unavailable"));
    const controller = new AbortController();
    const running = runHost(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    controller.abort();
    await running;
    expect(mocks.config.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it("stops on runtime invalidation and preserves temporary config errors", async () => {
    await expect(runHost(new AbortController().signal)).rejects.toThrow("replaced");
    const options: GatewayClientOptions = mocks.connect.mock.calls[0][0];
    mocks.config.mockRejectedValueOnce(new CloudError("cloud_unavailable"));
    await expect(options.beforeConnect!()).rejects.toThrow("unavailable");
    mocks.config.mockRejectedValueOnce(new CloudError("invalid_device_session"));
    expect(await options.beforeConnect!()).toBeNull();
    expect(mocks.login).not.toHaveBeenCalled();
  });
});
