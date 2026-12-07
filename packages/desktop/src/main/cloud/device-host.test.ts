import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, rs } from "@rstest/core";

rs.mock("electron", () => ({ shell: {} }));

rs.mock("../logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: rs.fn() }),
}));

import {
  createHelperPermissionCache,
  type HostEvent,
  type HostOptions,
  type LimitedHostOptions,
} from "@rome-os/node-core/host";
import { createComputerUseSettings } from "../computer-use-settings";
import { DeviceHost, type DeviceHostOptions, type DeviceStatus } from "./device-host";

const credential = {
  accessToken: `romemob_${"a".repeat(43)}`,
  deviceSessionId: "0f8e2a9c-6b1d-4c3e-9a7f-2d5b8c1e4f60",
};

/** A Gateway connection the test drives: events go in, and it ends when told. */
function fakeGateway<T extends HostOptions | LimitedHostOptions = HostOptions>() {
  const calls: T[] = [];
  let end: (error?: Error) => void = () => undefined;
  const connect = rs.fn(
    (options: T) =>
      new Promise<void>((resolve, reject) => {
        calls.push(options);
        end = (error) => (error ? reject(error) : resolve());
        options.signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  );
  return {
    connect,
    calls,
    emit: (event: HostEvent) => calls.at(-1)?.onEvent?.(event),
    end: (error?: Error) => end(error),
  };
}

const audit = {
  hint: "",
  start: async () => 1,
  end: () => {},
  host: () => {},
  status: async () => ({ state: "ok" as const }),
};

function host(overrides: Partial<DeviceHostOptions> = {}) {
  const gateway = fakeGateway();
  const limited = fakeGateway<LimitedHostOptions>();
  const statuses: DeviceStatus[] = [];
  const options: DeviceHostOptions = {
    cloudOrigin: "https://romeos.cc",
    deviceName: "RayBook",
    credential: async () => credential,
    enabled: () => true,
    signOut: rs.fn(async () => undefined),
    prepare: rs.fn(async () => undefined),
    onStatus: (status) => statuses.push(status),
    audit,
    connect: gateway.connect,
    connectLimited: limited.connect,
    ...overrides,
  };
  return { subject: new DeviceHost(options), options, gateway, limited, statuses };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("DeviceHost", () => {
  it("shares the local permission cache and helper configuration with the full host", async () => {
    const root = await mkdtemp(join(tmpdir(), "rome-device-host-"));
    const computerUseHelperPath = join(root, "Rome Computer Use.app");
    const ensureComputerUseHelper = rs.fn(async () => {
      await mkdir(computerUseHelperPath);
      return true;
    });
    const computerUseLocale = () => "ja";
    const probe = rs.fn(async () => false).mockResolvedValueOnce(true);
    const permissionCache = createHelperPermissionCache({ probe });
    const settings = createComputerUseSettings(computerUseHelperPath, () => true, {
      permissionCache,
      isOptedIn: () => true,
    });
    const { subject, gateway, limited, options } = host({
      computerUseHelperPath,
      computerUseLocale,
      permissionCache,
      ensureComputerUseHelper,
      strictBundledAppPath: true,
    });
    try {
      const binaryDir = join(computerUseHelperPath, "Contents/MacOS");
      await mkdir(binaryDir, { recursive: true });
      await writeFile(join(binaryDir, "RomeComputerUse"), "");
      await subject.start();
      const fullHost = gateway.calls[0];
      expect(fullHost.computerUseHelperPath).toBe(computerUseHelperPath);
      expect(fullHost.computerUseLocale).toBe(computerUseLocale);
      expect(fullHost.permissionCache).toBe(permissionCache);
      expect(fullHost.strictBundledAppPath).toBe(true);

      const remoteCache = fullHost.permissionCache!;
      await Promise.all([
        settings.refreshPermissions(),
        expect(remoteCache.check(computerUseHelperPath)).resolves.toBe(true),
      ]);
      expect(probe).toHaveBeenCalledExactlyOnceWith(computerUseHelperPath);
      expect(settings.status().state).toBe("on");
      settings.invalidatePermissions();
      await expect(remoteCache.check(computerUseHelperPath)).resolves.toBe(false);
      expect(settings.status().state).toBe("needs_permission");
      expect(probe).toHaveBeenCalledTimes(2);

      await rm(computerUseHelperPath, { recursive: true });
      await expect(fullHost.ensureComputerUseHelper!()).resolves.toBe(true);
      expect(ensureComputerUseHelper).toHaveBeenCalledTimes(1);
      expect((await stat(computerUseHelperPath)).isDirectory()).toBe(true);
      await subject.stop();
      options.enabled = () => false;
      await subject.start();
      expect(limited.calls[0]).not.toHaveProperty("computerUseHelperPath");
      expect(limited.calls[0]).not.toHaveProperty("computerUseLocale");
      expect(limited.calls[0]).not.toHaveProperty("permissionCache");
      expect(limited.calls[0]).not.toHaveProperty("ensureComputerUseHelper");
      expect(limited.calls[0]).not.toHaveProperty("strictBundledAppPath");
    } finally {
      await subject.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stays off without a Rome Cloud sign-in", async () => {
    const { subject, gateway, options } = host({ credential: async () => null });
    subject.start();
    await settle();
    expect(gateway.connect).not.toHaveBeenCalled();
    expect(options.prepare).not.toHaveBeenCalled();
    expect(subject.status()).toEqual({ state: "off" });
  });

  it("stays connected, in a limited mode, while Computer use is off", async () => {
    const { subject, gateway, limited, options } = host({ enabled: () => false });
    subject.start();
    await settle();
    // Nothing that can run programs is connected, and the login shell's PATH is not needed.
    expect(gateway.connect).not.toHaveBeenCalled();
    expect(options.prepare).not.toHaveBeenCalled();
    expect(limited.connect).toHaveBeenCalledTimes(1);
    expect(limited.calls[0].audit).toBe(audit);
    expect(subject.status()).toEqual({
      state: "disabled",
      deviceId: credential.deviceSessionId,
      name: "RayBook",
      connection: "connecting",
      computerUse: false,
    });
  });

  it("reports the real connection while Computer use is off, with the old state kept", async () => {
    const { subject, limited, statuses } = host({ enabled: () => false });
    subject.start();
    await settle();
    limited.emit({ type: "connection", status: "online" });
    expect(subject.status()).toMatchObject({
      state: "disabled",
      connection: "connected",
      computerUse: false,
    });
    limited.emit({ type: "connection", status: "retrying" });
    expect(subject.status()).toMatchObject({ state: "disabled", connection: "offline" });
    // Pages that predate `connection` only ever see "disabled".
    expect(new Set(statuses.map((status) => status.state))).toEqual(new Set(["disabled"]));
    expect(statuses.map((status) => (status.state === "off" ? null : status.connection))).toEqual([
      "connecting",
      "connected",
      "offline",
    ]);
  });

  it("gives notifications to the limited connection too", async () => {
    const onNotification = rs.fn();
    const { subject, limited } = host({ enabled: () => false, onNotification });
    subject.start();
    await settle();
    expect(limited.calls[0].onNotification).toBe(onNotification);
  });

  it("reconnects in the other mode when Computer use changes", async () => {
    let enabled = false;
    const { subject, gateway, limited } = host({ enabled: () => enabled });
    await subject.start();
    expect(limited.connect).toHaveBeenCalledTimes(1);
    // What setEnabled in the app does: stop, then start.
    await subject.stop();
    expect(limited.calls[0].signal.aborted).toBe(true);
    enabled = true;
    await subject.start();
    await settle();
    expect(gateway.connect).toHaveBeenCalledTimes(1);
    expect(subject.status()).toMatchObject({ state: "connecting", computerUse: true });
    gateway.emit({ type: "connection", status: "online" });
    expect(subject.status()).toMatchObject({ state: "connected", connection: "connected" });
    await subject.stop();
    enabled = false;
    await subject.start();
    await settle();
    expect(limited.connect).toHaveBeenCalledTimes(2);
    expect(subject.status()).toMatchObject({ state: "disabled", computerUse: false });
  });

  it("signs the app out when Rome Cloud revokes a limited connection", async () => {
    const { subject, limited, options } = host({ enabled: () => false });
    subject.start();
    await settle();
    limited.emit({ type: "connection", status: "revoked" });
    limited.emit({ type: "connection", status: "stopped" });
    limited.end(
      new Error("This device was removed from your account. Connect it again to add it back."),
    );
    await settle();
    expect(options.signOut).toHaveBeenCalledTimes(1);
    expect(subject.status()).toEqual({ state: "off" });
  });

  it("passes notifications from the Gateway connection to the app", async () => {
    const onNotification = rs.fn();
    const { subject, gateway } = host({ onNotification });
    subject.start();
    await settle();
    expect(gateway.calls[0].onNotification).toBe(onNotification);
  });

  it("connects as the device the app signed in as, once", async () => {
    const { subject, gateway } = host();
    subject.start();
    subject.start();
    await settle();
    expect(gateway.connect).toHaveBeenCalledTimes(1);
    const stored = await gateway.calls[0].credentials.load();
    expect(stored).toEqual({
      cloudUrl: "https://romeos.cc",
      token: credential.accessToken,
      deviceId: credential.deviceSessionId,
      name: "RayBook",
    });
  });

  it("records every remote request in the app's audit log", async () => {
    const { subject, gateway } = host();
    subject.start();
    await settle();
    expect(gateway.calls[0]?.audit).toBe(audit);
  });

  it("reports the name Rome Cloud gives the device once online", async () => {
    const { subject, gateway, statuses } = host();
    subject.start();
    await settle();
    gateway.emit({ type: "device", name: "Ray's MacBook", deviceId: credential.deviceSessionId });
    gateway.emit({ type: "connection", status: "online" });
    expect(subject.status()).toEqual({
      state: "connected",
      deviceId: credential.deviceSessionId,
      name: "Ray's MacBook",
      connection: "connected",
      computerUse: true,
    });
    gateway.emit({ type: "connection", status: "retrying" });
    expect(statuses.map((status) => status.state)).toEqual(["connecting", "connected", "offline"]);
  });

  it("never opens a second browser sign-in", async () => {
    const { subject, gateway } = host();
    subject.start();
    await settle();
    await expect(
      gateway.calls[0].authorize("https://romeos.cc", "RayBook", new AbortController().signal),
    ).rejects.toThrow("Sign in to Rome Cloud");
  });

  it("disconnects on stop without signing the app out", async () => {
    const { subject, gateway, options } = host();
    subject.start();
    await settle();
    await subject.stop();
    expect(gateway.calls[0].signal.aborted).toBe(true);
    expect(subject.status()).toEqual({ state: "off" });
    expect(options.signOut).not.toHaveBeenCalled();
  });

  it("waits for host cleanup before signing out and blocks reconnect until sign-out finishes", async () => {
    let endHost = () => {};
    let clearCredential = () => {};
    const hostEnded = new Promise<void>((resolve) => {
      endHost = resolve;
    });
    const clearingCredential = new Promise<void>((resolve) => {
      clearCredential = resolve;
    });
    const connect = rs.fn((_options: HostOptions) => hostEnded);
    const { subject, options } = host({
      connect,
      signOut: rs.fn(() => clearingCredential),
    });
    await subject.start();
    const signingOut = subject.signOut();
    expect(subject.signOut()).toBe(signingOut);
    expect(connect.mock.calls[0][0].signal.aborted).toBe(true);
    expect(options.signOut).not.toHaveBeenCalled();

    endHost();
    await settle();
    expect(options.signOut).toHaveBeenCalledTimes(1);
    await subject.start();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(subject.status()).toEqual({ state: "off" });

    options.credential = async () => null;
    clearCredential();
    await signingOut;
    await subject.start();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("signs the app out when Rome Cloud revokes the device", async () => {
    const { subject, gateway, options } = host();
    subject.start();
    await settle();
    gateway.emit({ type: "connection", status: "revoked" });
    // The host then stops the connection, which reports "stopped" before it ends.
    gateway.emit({ type: "connection", status: "stopped" });
    gateway.end(
      new Error("This device was removed from your account. Connect it again to add it back."),
    );
    await settle();
    expect(options.signOut).toHaveBeenCalledTimes(1);
    expect(subject.status()).toEqual({ state: "off" });
  });

  it("signs the app out when Rome Cloud rejects the stored sign-in", async () => {
    // connectHost asks authorize() for a new identity, and rejects with its error.
    const connect = rs.fn(async (options: HostOptions) => {
      await options.authorize(options.cloudUrl, options.name, options.signal);
    });
    const { subject, options } = host({ connect });
    subject.start();
    await settle();
    expect(options.signOut).toHaveBeenCalledTimes(1);
    expect(subject.status()).toEqual({ state: "off" });
  });

  it("keeps the sign-in when another connection replaces this one", async () => {
    const { subject, gateway, options } = host();
    subject.start();
    await settle();
    gateway.emit({ type: "connection", status: "superseded" });
    gateway.end(new Error("Another connection replaced this device. This process has stopped."));
    await settle();
    expect(options.signOut).not.toHaveBeenCalled();
    expect(subject.status()).toEqual({
      state: "offline",
      deviceId: credential.deviceSessionId,
      name: "RayBook",
      connection: "offline",
      computerUse: true,
    });
  });

  it("connects again after another connection replaced this one, waiting longer each time", async () => {
    rs.useFakeTimers();
    try {
      const { subject, gateway } = host();
      const replace = async () => {
        gateway.emit({ type: "connection", status: "superseded" });
        gateway.end(new Error("Another connection replaced this device."));
        await rs.advanceTimersByTimeAsync(0);
      };
      subject.start();
      await rs.advanceTimersByTimeAsync(0);
      await replace();
      await rs.advanceTimersByTimeAsync(59_999);
      expect(gateway.connect).toHaveBeenCalledTimes(1);
      await rs.advanceTimersByTimeAsync(1);
      expect(gateway.connect).toHaveBeenCalledTimes(2);
      expect(subject.status().state).toBe("connecting");

      await replace();
      await rs.advanceTimersByTimeAsync(119_999);
      expect(gateway.connect).toHaveBeenCalledTimes(2);
      await rs.advanceTimersByTimeAsync(1);
      expect(gateway.connect).toHaveBeenCalledTimes(3);

      // A connection that held for a while starts the wait over.
      gateway.emit({ type: "connection", status: "online" });
      await rs.advanceTimersByTimeAsync(10 * 60_000);
      await replace();
      await rs.advanceTimersByTimeAsync(60_000);
      expect(gateway.connect).toHaveBeenCalledTimes(4);
      await subject.stop();
    } finally {
      rs.useRealTimers();
    }
  });

  it("does not connect again after a stop while waiting to", async () => {
    rs.useFakeTimers();
    try {
      const { subject, gateway } = host();
      subject.start();
      await rs.advanceTimersByTimeAsync(0);
      gateway.emit({ type: "connection", status: "superseded" });
      gateway.end(new Error("Another connection replaced this device."));
      await rs.advanceTimersByTimeAsync(0);
      await subject.stop();
      await rs.advanceTimersByTimeAsync(30 * 60_000);
      expect(gateway.connect).toHaveBeenCalledTimes(1);
      expect(subject.status()).toEqual({ state: "off" });
    } finally {
      rs.useRealTimers();
    }
  });

  it("resolves start once the status says how it connects", async () => {
    let enabled = false;
    const { subject } = host({ enabled: () => enabled });
    await subject.start();
    expect(subject.status().state).toBe("disabled");
    await subject.stop();
    enabled = true;
    await subject.start();
    expect(subject.status().state).toBe("connecting");
  });

  it("goes straight to off when stopped on purpose", async () => {
    const { subject, gateway, statuses } = host();
    await subject.start();
    gateway.emit({ type: "connection", status: "online" });
    statuses.length = 0;
    const stopping = subject.stop();
    // The host reports "stopped" as it closes the connection.
    gateway.emit({ type: "connection", status: "stopped" });
    await stopping;
    expect(statuses.map((status) => status.state)).toEqual(["off"]);
  });

  it("prepares the computer once across reconnects", async () => {
    const { subject, gateway, options } = host();
    subject.start();
    await settle();
    await subject.stop();
    subject.start();
    await settle();
    expect(gateway.connect).toHaveBeenCalledTimes(2);
    expect(options.prepare).toHaveBeenCalledTimes(1);
  });
});
