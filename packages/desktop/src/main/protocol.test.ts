import { describe, expect, it, rs } from "@rstest/core";
import type { BrowserWindow } from "electron";

const logged = rs.hoisted(() => ({ warn: rs.fn() }));

rs.mock("electron", () => ({
  app: { on: rs.fn(), setAsDefaultProtocolClient: rs.fn() },
}));
rs.mock("./logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: logged.warn }),
}));

import { consumeProtocolFromArgv, setupProtocolHandler, waitForOpenRome } from "./protocol";

const ORIGIN = "https://ray.romeos.cc";

/** A Rome that already answers, while the app is still connecting to it. */
function connectingRome(options: { connects: boolean; onConnected?: () => void }) {
  const rome = {
    ready: false,
    ensureReady: rs.fn(async () => {
      if (!options.connects) return;
      rome.ready = true;
      options.onConnected?.();
    }),
    isReady: () => rome.ready,
    isServing: async () => true,
  };
  return rome;
}

describe("waitForOpenRome", () => {
  it("returns at once when the app is connected and the Rome answers", async () => {
    const rome = connectingRome({ connects: true });
    rome.ready = true;
    await waitForOpenRome(rome);
    expect(rome.ensureReady).not.toHaveBeenCalled();
  });

  it("waits for the app to connect even though the Rome already answers", async () => {
    const rome = connectingRome({ connects: true });
    await waitForOpenRome(rome);
    expect(rome.ensureReady).toHaveBeenCalledTimes(1);
  });

  it("fails when the app does not connect", async () => {
    const rome = connectingRome({ connects: false });
    await expect(waitForOpenRome(rome)).rejects.toThrow("did not become reachable");
  });
});

/** The main window, recording what it loads. Electron rejects a replaced load with errno -3. */
function mainWindow(options: { replaced?: boolean } = {}) {
  const loads: string[] = [];
  const window = {
    isMinimized: () => false,
    isVisible: () => true,
    restore: rs.fn(),
    show: rs.fn(),
    focus: rs.fn(),
    loadURL: rs.fn(async (url: string) => {
      loads.push(url);
      if (options.replaced && url.includes("/install-app/")) {
        throw Object.assign(new Error(`(-3) loading '${ORIGIN}/'`), { errno: -3 });
      }
    }),
  };
  return { loads, window };
}

describe("a rome:// link that launches the app", () => {
  it("opens the install page after the dashboard the app opens on connecting", async () => {
    const { loads, window } = mainWindow();
    // Connecting makes the app open its dashboard, as the "ready" status does.
    const rome = connectingRome({
      connects: true,
      onConnected: () => void window.loadURL(`${ORIGIN}/`),
    });
    setupProtocolHandler({
      ensureMainWindow: async () => window as unknown as BrowserWindow,
      getDashboardUrl: () => ORIGIN,
      waitForRuntime: () => waitForOpenRome(rome),
    });

    consumeProtocolFromArgv(["Rome.exe", "rome://install/painting-wand"]);
    await rs.waitFor(() => expect(loads).toHaveLength(2));

    expect(loads).toEqual([`${ORIGIN}/`, `${ORIGIN}/install-app/painting-wand`]);
  });

  it("does not report the replaced dashboard load as a failure", async () => {
    logged.warn.mockClear();
    const { loads, window } = mainWindow({ replaced: true });
    const rome = connectingRome({
      connects: true,
      onConnected: () => void window.loadURL(`${ORIGIN}/`),
    });
    setupProtocolHandler({
      ensureMainWindow: async () => window as unknown as BrowserWindow,
      getDashboardUrl: () => ORIGIN,
      waitForRuntime: () => waitForOpenRome(rome),
    });

    consumeProtocolFromArgv(["Rome.exe", "rome://install/painting-wand"]);
    await rs.waitFor(() => expect(loads).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(logged.warn).not.toHaveBeenCalled();
  });
});
