import { afterEach, describe, expect, it, rs } from "@rstest/core";

const exposed = rs.hoisted(() => ({ value: undefined as Record<string, unknown> | undefined }));
const ipcRenderer = rs.hoisted(() => ({
  invoke: rs.fn(),
  on: rs.fn(),
  removeListener: rs.fn(),
  send: rs.fn(),
}));
rs.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (_key: string, api: Record<string, unknown>) => {
      exposed.value = api;
    },
  },
  ipcRenderer,
}));

const realPlatform = process.platform;

async function load(protocol: string, platform: NodeJS.Platform = "linux") {
  rs.resetModules();
  Object.defineProperty(process, "platform", { value: platform });
  Object.assign(globalThis, {
    location: { protocol },
    document: { readyState: "complete", documentElement: { classList: { add: () => {} } } },
  });
  await import("./index");
  return exposed.value!;
}

afterEach(() => {
  rs.clearAllMocks();
  Object.defineProperty(process, "platform", { value: realPlatform });
  Reflect.deleteProperty(globalThis, "location");
  Reflect.deleteProperty(globalThis, "document");
});

describe("preload bridge", () => {
  it("gives remote pages the limited bridge, including locale writes but no audit access", async () => {
    const remote = await load("https:");
    expect(Object.keys(remote)).toEqual(["device", "microphone", "setAppLocale"]);
    expect(remote.microphone).toBe(true);
    expect(remote.audit).toBeUndefined();
    const setAppLocale = remote.setAppLocale as (tag: string | null) => Promise<void>;
    await setAppLocale("zh-Hant");
    await setAppLocale(null);
    expect(rs.mocked(ipcRenderer.invoke).mock.calls).toEqual([
      ["locale:setAppPreference", "zh-Hant"],
      ["locale:setAppPreference", null],
    ]);
    // Settings, such as the notifications choice, belong to the app's own pages.
    expect(remote.settings).toBeUndefined();
    // The device bridge can open the local audit window, but carries nothing from the log.
    expect(Object.keys(remote.device as object).sort()).toEqual(
      ["get", "onStatus", "openAuditLog", "pickFolder", "setEnabled"].sort(),
    );
  });

  it("adds the Desktop apps bridge on macOS, which carries only adding an app and the share shortcut", async () => {
    const remote = await load("https:", "darwin");
    expect(Object.keys(remote)).toEqual([
      "device",
      "microphone",
      "setAppLocale",
      "apps",
      "quickStart",
      "quickStartShortcut",
    ]);
    expect(Object.keys(remote.apps as object)).toEqual(["addToDesktop", "useWithShareShortcut"]);
  });

  it("gives remote pages on macOS the quick start box's three one-way messages, not its key", async () => {
    const remote = await load("https:", "darwin");
    const box = remote.quickStart as {
      sent(chatId?: string): void;
      close(): void;
      resize(height: number): void;
    };
    box.sent("topic-1");
    box.sent();
    box.close();
    box.resize(120);
    expect(rs.mocked(ipcRenderer.send).mock.calls).toEqual([
      ["quickStart:sent", "topic-1"],
      ["quickStart:sent", undefined],
      ["quickStart:close"],
      ["quickStart:resize", 120],
    ]);
    expect(rs.mocked(ipcRenderer.invoke)).not.toHaveBeenCalled();
  });

  it("lets the open Rome's Settings read, record and change the quick start key on macOS", async () => {
    const remote = await load("https:", "darwin");
    const shortcut = remote.quickStartShortcut as {
      get(): Promise<unknown>;
      set(press: unknown): Promise<unknown>;
      record(recording: boolean): Promise<void>;
    };
    const press = { code: "KeyK", meta: true, ctrl: false, alt: false, shift: true };
    await shortcut.get();
    await shortcut.record(true);
    await shortcut.set(press);
    await shortcut.set(null);
    expect(rs.mocked(ipcRenderer.invoke).mock.calls).toEqual([
      ["quickStart:get"],
      ["quickStart:record", true],
      ["quickStart:set", press],
      ["quickStart:set", null],
    ]);
    expect((await load("https:")).quickStartShortcut).toBeUndefined();
  });

  it("gives the app's own pages the audit log and supports initial and live audit locale", async () => {
    const local = await load("file:");
    expect(Object.keys(local.audit as object).sort()).toEqual(
      [
        "content",
        "counts",
        "get",
        "getLocale",
        "list",
        "onLocaleChange",
        "reveal",
        "stats",
        "status",
      ].sort(),
    );
    const audit = local.audit as {
      getLocale(): Promise<string>;
      onLocaleChange(listener: (locale: string) => void): () => void;
    };
    rs.mocked(ipcRenderer.invoke).mockResolvedValueOnce("zh-Hans");
    await expect(audit.getLocale()).resolves.toBe("zh-Hans");
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith("audit:locale");
    const callback = rs.fn();
    const off = audit.onLocaleChange(callback);
    const [channel, listener] = rs.mocked(ipcRenderer.on).mock.calls[0];
    expect(channel).toBe("audit:localeChanged");
    listener({} as Electron.IpcRendererEvent, "ja");
    expect(callback).toHaveBeenCalledExactlyOnceWith("ja");
    off();
    expect(ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith(channel, listener);
  });
});
