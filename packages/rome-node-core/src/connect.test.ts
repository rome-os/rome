import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExecutor } from "./executor.js";
import * as executorModule from "./executor.js" with { rstest: "importActual" };
import { connectHost } from "./connect.js";
import { CloudError } from "./cloud.js";
import * as cloudModule from "./cloud.js" with { rstest: "importActual" };
import { decodeMeta, encodeMeta, FRAME_TYPE, type Frame } from "./frame.js";
import type { GatewayClientOptions } from "./client.js";
import type { OutboundEnvelope } from "./protocol.js";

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
  it("checks the device switch before dispatching JSON, binary requests and transfer continuations", async () => {
    let enabled = true;
    const controller = new AbortController();
    const send = rs.fn(() => true);
    const sendFrame = rs.fn((_frame: Frame) => true);
    const fake = {
      receive: rs.fn(),
      receiveFrame: rs.fn(),
      disconnect: rs.fn(),
      idle: async () => {},
    };
    rs.mocked(createExecutor).mockReturnValueOnce(fake);
    const gateway = new Promise<GatewayClientOptions>((resolve) => {
      mocks.connect.mockImplementation((options: GatewayClientOptions) => {
        resolve(options);
        return { stop: rs.fn(), send, sendFrame };
      });
    });
    const options = {
      cloudUrl: saved.cloudUrl,
      name: saved.name,
      credentials: { load: mocks.read, save: mocks.write, clear: mocks.remove },
      signal: controller.signal,
      authorize: mocks.login,
      audit: noAudit,
      executionEnabled: () => enabled,
    };
    const host = connectHost(options);
    try {
      const { onMessage, onFrame } = await gateway;
      const payload = { type: "request", action: "exec", args: {} };
      const message = { from: "peer", id: "test", payload };
      const frame = {
        type: FRAME_TYPE.request,
        peer: "peer",
        id: "test",
        meta: encodeMeta(payload),
        body: new Uint8Array(),
      };
      enabled = false;
      onMessage(message);
      onFrame!(frame);
      onFrame!({ ...frame, meta: encodeMeta({ type: "transfer", kind: "data", offset: 0 }) });
      expect(fake.receive).not.toHaveBeenCalled();
      expect(fake.receiveFrame).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            error: expect.objectContaining({ code: "computer_use_off" }),
          }),
        }),
      );
      const frames = sendFrame.mock.calls;
      expect(decodeMeta(frames[0][0].meta)).toMatchObject({ error: { code: "computer_use_off" } });
      expect(decodeMeta(frames[1][0].meta)).toMatchObject({
        type: "transfer",
        kind: "abort",
        code: "computer_use_off",
      });
      enabled = true;
      onMessage(message);
      onFrame!(frame);
      expect(fake.receive).toHaveBeenCalledWith(message);
      expect(fake.receiveFrame).toHaveBeenCalledWith(frame);
    } finally {
      controller.abort();
      await host;
    }
  });

  it("refuses exec and transfer.open when the device switch turns off during their audit writes", async () => {
    rs.useRealTimers();
    const config = join(home, "web-config.json");
    const marker = join(home, "exec-started");
    writeFileSync(config, JSON.stringify({ executionEnabled: true }));
    let finishAudit!: (seq: number) => void;
    const auditWrite = new Promise<number>((resolve) => {
      finishAudit = resolve;
    });
    const start = rs.fn(() => auditWrite);
    const send = rs.fn((_message: OutboundEnvelope) => true);
    const sendFrame = rs.fn((_frame: Frame) => true);
    mocks.connect.mockReturnValue({ stop: rs.fn(), send, sendFrame });
    const controller = new AbortController();
    const host = connectHost({
      cloudUrl: saved.cloudUrl,
      name: saved.name,
      credentials: { load: mocks.read, save: mocks.write, clear: mocks.remove },
      authorize: mocks.login,
      signal: controller.signal,
      audit: { ...noAudit, start },
      executionEnabled: () => JSON.parse(readFileSync(config, "utf8")).executionEnabled,
    });
    try {
      await expect.poll(() => mocks.connect.mock.calls.length).toBe(1);
      const { onMessage, onFrame }: GatewayClientOptions = mocks.connect.mock.calls[0][0];
      onMessage({
        id: "exec",
        from: "peer",
        payload: {
          type: "request",
          action: "exec",
          args: {
            command: process.execPath,
            args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", marker],
          },
        },
      });
      onFrame!({
        type: FRAME_TYPE.request,
        id: "transfer",
        peer: "peer",
        body: new Uint8Array(),
        meta: encodeMeta({
          type: "request",
          action: "transfer.open",
          args: { direction: "pull", path: config },
        }),
      });
      expect(start).toHaveBeenCalledTimes(2);
      writeFileSync(config, JSON.stringify({ executionEnabled: false }));
      finishAudit(1);
      const refusal = { ok: false, error: { code: "computer_use_off" } };
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(send.mock.calls[0][0].payload).toMatchObject(refusal);
      expect(existsSync(marker)).toBe(false);
      expect(sendFrame).toHaveBeenCalledTimes(1);
      expect(decodeMeta(sendFrame.mock.calls[0][0].meta)).toMatchObject(refusal);
    } finally {
      controller.abort();
      await host;
    }
  });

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
