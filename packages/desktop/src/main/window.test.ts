import { runInNewContext } from "node:vm";
import { describe, expect, it, rs } from "@rstest/core";
import type { BrowserWindow } from "electron";

const navigation = rs.hoisted(() => ({
  loadFile: rs.fn(async () => {}),
  loadURL: rs.fn(async () => {}),
}));

rs.mock("electron", () => ({
  BrowserWindow: class {
    webContents = { setWindowOpenHandler: rs.fn(), on: rs.fn() };
    on = rs.fn();
    once = rs.fn();
    loadFile = navigation.loadFile;
    loadURL = navigation.loadURL;
  },
  session: { defaultSession: { webRequest: { onHeadersReceived: rs.fn() } } },
  shell: { openExternal: rs.fn() },
  nativeTheme: { shouldUseDarkColors: false, on: rs.fn(), off: rs.fn() },
}));
rs.mock("./lifecycle", () => ({ isQuitting: () => false }));

import {
  clearDashboardLanguagePreference,
  contentSecurityPolicy,
  createMainWindow,
  loadFailureAction,
  policyAppliesTo,
} from "./window";
import { ONBOARDING_HTML } from "./ipc-trust";
import { createMacOnboarding } from "./mac-onboarding";
import type { Runtime } from "./runtime/runtime";

it("opens This Mac when a relaunched window already has a ready Rome on an unfinished Mac", async () => {
  const data = new Map<string, string>();
  const settings = {
    read: (key: string) => data.get(key) ?? null,
    write: (key: string, value: string) => {
      data.set(key, value);
    },
    remove: (key: string) => {
      data.delete(key);
    },
  };
  const dashboardUrl = "https://work.romeos.cc";
  const runtime = { getDashboardUrl: () => dashboardUrl, isReady: () => true } as Runtime;
  const open = () =>
    createMainWindow(runtime, { macSetupDue: createMacOnboarding("darwin", settings).isDue });

  // A Mac that finished the step opens the Rome directly.
  settings.write("onboarding.thisMac", "done");
  await open();
  expect(navigation.loadURL).toHaveBeenCalledExactlyOnceWith(dashboardUrl);
  expect(navigation.loadFile).not.toHaveBeenCalled();

  // A Rome Cloud sign-out, or an upgrade from a build without the step, brings it back.
  createMacOnboarding("darwin", settings).signedOut();
  await open();
  expect(navigation.loadFile).toHaveBeenCalledExactlyOnceWith(ONBOARDING_HTML);
  expect(navigation.loadURL).toHaveBeenCalledTimes(1);
});

it("clears a pending language choice from the dashboard before sign-out", async () => {
  const origin = "https://ray.romeos.cc";
  const localStorage = new Map([
    ["rome.lang.explicit", "zh-CN"],
    ["rome.lang", "zh-CN"],
  ]);
  const executeJavaScriptInIsolatedWorld = rs.fn(
    async (_world: number, [{ code }]: { code: string }[]) => {
      runInNewContext(code, {
        location: { origin },
        localStorage: { removeItem: (key: string) => localStorage.delete(key) },
      });
    },
  );
  const flushStorageData = rs.fn();
  const mainFrame = { url: `${origin}/chat`, parent: null };
  const win = {
    isDestroyed: () => false,
    webContents: {
      mainFrame,
      executeJavaScriptInIsolatedWorld,
      session: { flushStorageData },
    },
  } as unknown as BrowserWindow;

  await clearDashboardLanguagePreference(win, origin);
  expect(executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(1);
  expect(flushStorageData).toHaveBeenCalledTimes(1);
  expect([...localStorage]).toEqual([["rome.lang", "zh-CN"]]);

  mainFrame.url = "https://github.com/login";
  await clearDashboardLanguagePreference(win, origin);
  expect(executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(1);
});

describe("contentSecurityPolicy", () => {
  const policy = contentSecurityPolicy();

  it("lets the app's pages load only their own files", () => {
    expect(policy).toContain("default-src 'self' 'unsafe-inline';");
    expect(policy).toContain("connect-src 'self';");
    expect(policy).toContain("frame-src 'none';");
  });

  // These pages used to share a policy with the dashboard on the private VM's
  // loopback proxy. Nothing they load comes from there any more.
  it("no longer names loopback or Rome Cloud sources", () => {
    expect(policy).not.toMatch(/127\.0\.0\.1|localhost|romeos\.cc|googletagmanager/);
  });
});

describe("policyAppliesTo", () => {
  it("covers the packaged pages", () => {
    expect(policyAppliesTo("file:///Applications/Rome.app/onboarding.html")).toBe(true);
  });

  // The Rome the window opens is a website with its own headers, and so is a
  // dev stack opened through ROME_DESKTOP_DASHBOARD_URL.
  it("leaves every Rome alone", () => {
    expect(policyAppliesTo("https://ray.romeos.cc/")).toBe(false);
    expect(policyAppliesTo("http://127.0.0.1:4141/")).toBe(false);
    expect(policyAppliesTo("http://localhost:3000/")).toBe(false);
  });

  it("leaves the pages that this header was breaking alone", () => {
    // GitHub sends default-src 'none' and loads its assets from a CDN ours
    // never named, so replacing its policy left the sign-in page unstyled.
    expect(policyAppliesTo("https://github.com/login")).toBe(false);
    expect(policyAppliesTo("https://github.githubassets.com/assets/light.css")).toBe(false);
    expect(policyAppliesTo("https://romeos.cc/store")).toBe(false);
  });

  it("declines anything it cannot parse", () => {
    expect(policyAppliesTo("")).toBe(false);
    expect(policyAppliesTo("about:blank")).toBe(false);
  });
});

describe("loadFailureAction", () => {
  const failure = { errorCode: -105, isMainFrame: true, onDashboard: true };

  it("reports a failed dashboard load", () => {
    expect(loadFailureAction(failure)).toBe("report");
  });

  // The private VM's dashboard used to retry these every 2 s while it
  // restarted. A hosted Rome gets the status page and its Try again instead.
  it("reports refused and offline loads instead of retrying them", () => {
    expect(loadFailureAction({ ...failure, errorCode: -102 })).toBe("report");
    expect(loadFailureAction({ ...failure, errorCode: -106 })).toBe("report");
  });

  it("ignores replaced loads, subframes, and pages off the dashboard", () => {
    expect(loadFailureAction({ ...failure, errorCode: -3 })).toBe("ignore");
    expect(loadFailureAction({ ...failure, isMainFrame: false })).toBe("ignore");
    expect(loadFailureAction({ ...failure, onDashboard: false })).toBe("ignore");
  });
});
