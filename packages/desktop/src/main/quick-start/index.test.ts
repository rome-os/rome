import { beforeEach, describe, expect, it, rs } from "@rstest/core";

const electron = rs.hoisted(() => {
  const shortcuts = new Map<string, () => void>();
  /** Accelerators another app holds. */
  const taken = new Set<string>();
  const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
  const windows: FakeWindow[] = [];
  class FakeWindow {
    visible = false;
    focused = false;
    loads: string[] = [];
    bounds = { x: 0, y: 0, width: 640, height: 72 };
    events = new Map<string, () => void>();
    webContents = { setWindowOpenHandler() {} };
    constructor(public options: Record<string, unknown>) {
      windows.push(this);
    }
    static getAllWindows() {
      return windows;
    }
    loadURL(url: string) {
      this.loads.push(url);
      return Promise.resolve();
    }
    isDestroyed() {
      return false;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return this.focused;
    }
    show() {
      this.visible = true;
    }
    focus() {
      this.focused = true;
    }
    hide() {
      this.visible = false;
      this.focused = false;
    }
    getSize() {
      return [this.bounds.width, this.bounds.height];
    }
    setSize(width: number, height: number) {
      this.bounds = { ...this.bounds, width, height };
    }
    setBounds(bounds: typeof this.bounds) {
      this.bounds = bounds;
    }
    setVisibleOnAllWorkspaces() {}
    on(event: string, listener: () => void) {
      this.events.set(event, listener);
    }
  }
  return { shortcuts, taken, listeners, windows, FakeWindow };
});

rs.mock("electron", () => ({
  app: { on: rs.fn(), hide: rs.fn() },
  BrowserWindow: electron.FakeWindow,
  globalShortcut: {
    register: (accelerator: string, callback: () => void) => {
      if (electron.taken.has(accelerator)) return false;
      electron.shortcuts.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => electron.shortcuts.delete(accelerator),
  },
  ipcMain: {
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) =>
      electron.listeners.set(channel, listener),
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
  },
  shell: { openExternal: rs.fn() },
}));
rs.mock("../lifecycle", () => ({ isQuitting: () => false }));
rs.mock("../logger", () => ({
  createLogger: () => ({ info: rs.fn(), warn: rs.fn() }),
}));

import { setupQuickStart, type QuickStartDeps } from "./index";
import { QUICK_START_KEY } from "./state";

const ORIGIN = "https://ray.romeos.cc";

function memorySettings(initial: string | null = null) {
  const values = new Map<string, string>();
  if (initial !== null) values.set(QUICK_START_KEY, initial);
  return {
    values,
    read: (key: string) => values.get(key) ?? null,
    write: (key: string, value: string) => values.set(key, value),
  };
}

function deps(overrides: Partial<QuickStartDeps> = {}): QuickStartDeps {
  return {
    origin: () => ORIGIN,
    isReady: () => true,
    showMainWindow: rs.fn(async () => {}),
    openChat: rs.fn(async () => {}),
    ...overrides,
  };
}

const press = (accelerator = "Alt+Space") => electron.shortcuts.get(accelerator)?.();
const panel = () => electron.windows[0];
/** An IPC event from `frameUrl`, sent by the box's page unless `sender` says otherwise. */
const event = (frameUrl = `${ORIGIN}/quick`, sender: unknown = panel()?.webContents) => ({
  sender,
  senderFrame: { url: frameUrl, parent: null },
});
const send = (channel: string, from: unknown, ...args: unknown[]) =>
  electron.listeners.get(channel)?.(from, ...args);

beforeEach(() => {
  electron.shortcuts.clear();
  electron.taken.clear();
  electron.listeners.clear();
  electron.windows.length = 0;
});

describe("the quick start key", () => {
  it("is ⌥Space until the user picks another", () => {
    const quickStart = setupQuickStart(memorySettings(), deps());
    expect([...electron.shortcuts.keys()]).toEqual(["Alt+Space"]);
    expect(quickStart.shortcut()).toEqual({
      accelerator: "Alt+Space",
      label: "⌥Space",
      registered: true,
    });
  });

  it("says when another app holds it", () => {
    electron.taken.add("Alt+Space");
    const quickStart = setupQuickStart(memorySettings(), deps());
    expect(quickStart.shortcut()).toMatchObject({ accelerator: "Alt+Space", registered: false });
  });

  it("moves to a new key and saves it, or keeps the old one when another app holds the new one", () => {
    const settings = memorySettings();
    const quickStart = setupQuickStart(settings, deps());
    const changed = rs.fn();
    quickStart.onChange(changed);

    expect(quickStart.setShortcut("Command+Shift+K")).toMatchObject({ registered: true });
    expect([...electron.shortcuts.keys()]).toEqual(["Command+Shift+K"]);
    expect(settings.values.get(QUICK_START_KEY)).toBe("Command+Shift+K");
    expect(changed).toHaveBeenCalledOnce();

    electron.taken.add("Control+Alt+2");
    expect(() => quickStart.setShortcut("Control+Alt+2")).toThrow("⌃⌥2 is used by another app.");
    expect([...electron.shortcuts.keys()]).toEqual(["Command+Shift+K"]);
    expect(settings.values.get(QUICK_START_KEY)).toBe("Command+Shift+K");
  });

  it("turns off, and stays off on the next launch", () => {
    const settings = memorySettings();
    setupQuickStart(settings, deps()).setShortcut(null);
    expect(electron.shortcuts.size).toBe(0);
    expect(settings.values.get(QUICK_START_KEY)).toBe("");

    electron.listeners.clear();
    expect(setupQuickStart(settings, deps()).shortcut()).toEqual({
      accelerator: null,
      label: null,
      registered: false,
    });
    expect(electron.shortcuts.size).toBe(0);
  });

  it("lets the key through while Settings records a new one", () => {
    const quickStart = setupQuickStart(memorySettings(), deps());
    quickStart.setRecording(true);
    expect(electron.shortcuts.size).toBe(0);
    quickStart.setRecording(false);
    expect([...electron.shortcuts.keys()]).toEqual(["Alt+Space"]);
  });
});

describe("the box", () => {
  it("opens over the display with the Rome's /quick page, which stays loaded between presses", () => {
    setupQuickStart(memorySettings(), deps());
    press();
    expect(panel().options).toMatchObject({ type: "panel", frame: false, show: false });
    expect(panel().loads).toEqual([`${ORIGIN}/quick`]);
    expect(panel().bounds).toEqual({ x: 400, y: 200, width: 640, height: 72 });
    expect(panel().isVisible() && panel().isFocused()).toBe(true);

    press();
    expect(panel().isVisible()).toBe(false);
    press();
    expect(panel().isVisible()).toBe(true);
    expect(panel().loads).toHaveLength(1);
  });

  it("hides when the user clicks into another app", () => {
    setupQuickStart(memorySettings(), deps());
    press();
    panel().events.get("blur")?.();
    expect(panel().isVisible()).toBe(false);
  });

  it("shows the main window instead while the Rome needs the user", () => {
    const options = deps({ isReady: () => false });
    setupQuickStart(memorySettings(), options);
    press();
    expect(electron.windows).toHaveLength(0);
    expect(options.showMainWindow).toHaveBeenCalledOnce();
  });

  it("opens the chat a message went to, the main chat without one, and hides", () => {
    const options = deps();
    setupQuickStart(memorySettings(), options);
    press();
    send("quickStart:sent", event(), "topic_1");
    expect(options.openChat).toHaveBeenLastCalledWith("/chat/topic_1");
    expect(panel().isVisible()).toBe(false);

    press();
    send("quickStart:sent", event());
    expect(options.openChat).toHaveBeenLastCalledWith("/message");
  });

  it("takes messages only from its own page on the open Rome", () => {
    const options = deps();
    setupQuickStart(memorySettings(), options);
    press();
    send("quickStart:sent", event(`${ORIGIN}/message`, { other: true }));
    send("quickStart:sent", event("https://evil.example/quick"));
    send("quickStart:sent", event(), "../settings");
    send("quickStart:close", event("https://evil.example/quick"));
    expect(options.openChat).not.toHaveBeenCalled();
    expect(panel().isVisible()).toBe(true);

    send("quickStart:resize", event(), 300);
    expect(panel().bounds.height).toBe(300);
    send("quickStart:close", event());
    expect(panel().isVisible()).toBe(false);
  });
});
