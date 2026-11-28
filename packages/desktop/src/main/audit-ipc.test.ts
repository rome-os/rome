import { EventEmitter } from "node:events";
import { describe, expect, it, rs } from "@rstest/core";

rs.mock("electron", () => ({
  ipcMain: { handle: rs.fn() },
  BrowserWindow: class extends EventEmitter {
    webContents = { send: rs.fn() };
    constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
      super();
    }
    isDestroyed = rs.fn(() => false);
    isMinimized = rs.fn(() => true);
    restore = rs.fn();
    show = rs.fn();
    focus = rs.fn();
    setTitle = rs.fn();
    loadFile = rs.fn();
  },
  app: { getVersion: () => "0.0.0" },
  shell: { showItemInFolder: rs.fn() },
}));

rs.mock("./lifecycle", () => ({ isQuitting: () => false }));
rs.mock("@rome-os/node-core/host", () => ({ AuditStore: { open: rs.fn() } }));

import { ipcMain } from "electron";
import type { AuditStore } from "@rome-os/node-core/host";
import { registerAuditHandlers } from "./audit";
import type { DesktopLocale } from "./locale";
import { createAuditWindow } from "./window";

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const registered = new Map<string, Handler>();

const store = {
  path: "/Users/me/.rome-desktop/audit/audit.db",
  status: async () => ({ state: "ok" }),
  summary: () => ({ records: 1 }),
  list: rs.fn(() => []),
  get: () => null,
  content: () => null,
} as unknown as AuditStore;

const sender = (url: string) => ({ senderFrame: { url }, sender: {} });

describe("audit IPC", () => {
  registerAuditHandlers(store, () => "ja");
  for (const [channel, handler] of (
    ipcMain.handle as unknown as { mock: { calls: [string, Handler][] } }
  ).mock.calls)
    registered.set(channel, handler);
  const channels = [
    "audit:locale",
    "audit:status",
    "audit:list",
    "audit:get",
    "audit:counts",
    "audit:stats",
    "audit:content",
    "audit:reveal",
  ];

  it("answers only the app's own file: pages", async () => {
    expect([...registered.keys()].sort()).toEqual([...channels].sort());
    for (const channel of channels)
      for (const url of ["https://ray.romeos.cc/settings/devices", "http://127.0.0.1:4141/", ""])
        expect(() => registered.get(channel)!(sender(url), 1, "stdout")).toThrow(
          `${channel} is not available to this page`,
        );
    expect(registered.get("audit:locale")!(sender("file:///Rome.app/audit.html"))).toBe("ja");
    expect(await registered.get("audit:status")!(sender("file:///Rome.app/audit.html"))).toEqual({
      records: 1,
    });
  });

  it("validates what a page asks for", async () => {
    const file = sender("file:///Rome.app/audit.html");
    registered.get("audit:list")!(file, { action: "exec", limit: 5 });
    expect(store.list).toHaveBeenCalledWith({ action: "exec", limit: 5 });
    expect(() => registered.get("audit:list")!(file, { sql: "DROP TABLE events" })).toThrow();
    expect(() => registered.get("audit:content")!(file, 1, "../../etc/passwd")).toThrow();
    expect(() => registered.get("audit:get")!(file, -1)).toThrow();
  });
});

it("reuses the localized audit window and updates the title and renderer until it closes", () => {
  let current: DesktopLocale = "zh-Hant";
  let change: (value: DesktopLocale) => void = () => {};
  const unsubscribe = rs.fn();
  const locale = {
    resolve: () => current,
    onChange: (listener: (value: DesktopLocale) => void) => {
      change = listener;
      return unsubscribe;
    },
  };
  const win = createAuditWindow(locale);
  expect(win).toMatchObject({ options: { title: "Computer Use 記錄" } });
  expect(win.loadFile).toHaveBeenCalledWith(expect.stringContaining("audit.html"));
  const preventDefault = rs.fn();
  win.emit("page-title-updated", { preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();

  current = "ja";
  change(current);
  expect(win.setTitle).toHaveBeenCalledWith("Computer Use ログ");
  expect(win.webContents.send).toHaveBeenCalledWith("audit:localeChanged", "ja");
  expect(createAuditWindow(locale)).toBe(win);
  expect(win.restore).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  win.emit("closed");
  expect(unsubscribe).toHaveBeenCalledOnce();

  const reopened = createAuditWindow(locale);
  expect(reopened).not.toBe(win);
  expect(reopened).toMatchObject({ options: { title: "Computer Use ログ" } });
  reopened.emit("closed");
});
