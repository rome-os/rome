import { PassThrough } from "stream";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";

const electron = rs.hoisted(() => ({
  shortcuts: new Map<string, () => void>(),
  /** Accelerators another app holds. */
  taken: new Set<string>(),
}));

rs.mock("electron", () => ({
  app: { on: rs.fn() },
  globalShortcut: {
    register: (accelerator: string, callback: () => void) => {
      if (electron.taken.has(accelerator)) return false;
      electron.shortcuts.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => electron.shortcuts.delete(accelerator),
  },
}));
rs.mock("../logger", () => ({
  createLogger: () => ({ info: rs.fn(), warn: rs.fn() }),
}));

import {
  changeQuickStartKey,
  type QuickStartDeps,
  type QuickStartHelper,
  setupQuickStart,
} from "./index";
import { QUICK_START_KEY } from "./state";

const ORIGIN = "https://ray.romeos.cc";
const CHATS = {
  chats: [
    { id: "concierge", name: "Main chat", main: true, unread: 0 },
    { id: "t1", name: "Travel", main: false, unread: 0 },
  ],
};

/** A helper process: what the app writes to it, and a way to answer as the box would. */
function fakeHelper() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const written: Record<string, unknown>[] = [];
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean)) written.push(JSON.parse(line));
  });
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    stdin,
    stdout,
    written,
    kill: rs.fn(),
    on(event: string, listener: (...args: unknown[]) => void) {
      listeners.set(event, listener);
      return this;
    },
    say: (message: Record<string, unknown>) => stdout.write(`${JSON.stringify(message)}\n`),
    exit: () => listeners.get("exit")?.(0),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function memorySettings(initial: string | null = null) {
  const values = new Map<string, string>();
  if (initial !== null) values.set(QUICK_START_KEY, initial);
  return {
    values,
    read: (key: string) => values.get(key) ?? null,
    write: (key: string, value: string) => values.set(key, value),
  };
}

function setup(overrides: Partial<QuickStartDeps> = {}, settings = memorySettings()) {
  const helpers: ReturnType<typeof fakeHelper>[] = [];
  const fetch = rs.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/api/concierge/chats")) return Response.json(CHATS);
    if (url.endsWith("/api/chat/sessions?scope=mine")) return Response.json([]);
    if (init?.method === "POST") return Response.json({ turnId: "t" });
    return new Response("{}", { status: 404 });
  });
  const deps: QuickStartDeps = {
    origin: () => ORIGIN,
    isReady: () => true,
    showMainWindow: rs.fn(async () => {}),
    openChat: rs.fn(async () => {}),
    fetch,
    locale: () => "en",
    helperPath: "/Applications/Rome.app/Contents/Resources/native/rome-quick-start",
    logoPath: "/Applications/Rome.app/Contents/Resources/tray/trayTemplate@2x.png",
    spawnHelper: () => {
      const helper = fakeHelper();
      helpers.push(helper);
      return helper as unknown as QuickStartHelper;
    },
    ...overrides,
  };
  const quickStart = setupQuickStart(settings, deps);
  return { quickStart, deps, fetch, helpers, helper: () => helpers.at(-1)! };
}

const press = (accelerator = "Alt+Space") => electron.shortcuts.get(accelerator)?.();

beforeEach(() => {
  electron.shortcuts.clear();
  electron.taken.clear();
});

describe("the quick start key", () => {
  it("is ⌥Space until the user picks another", () => {
    const { quickStart } = setup();
    expect([...electron.shortcuts.keys()]).toEqual(["Alt+Space"]);
    expect(quickStart.shortcut()).toEqual({
      accelerator: "Alt+Space",
      label: "⌥Space",
      registered: true,
    });
  });

  it("says when another app holds it", () => {
    electron.taken.add("Alt+Space");
    expect(setup().quickStart.shortcut()).toMatchObject({ registered: false });
  });

  it("moves to a new key and saves it, or keeps the old one when another app holds the new one", () => {
    const settings = memorySettings();
    const { quickStart } = setup({}, settings);
    const changed = rs.fn();
    quickStart.onChange(changed);
    expect(quickStart.setShortcut("Command+Shift+K")).toMatchObject({ registered: true });
    expect([...electron.shortcuts.keys()]).toEqual(["Command+Shift+K"]);
    expect(settings.values.get(QUICK_START_KEY)).toBe("Command+Shift+K");
    expect(changed).toHaveBeenCalledOnce();

    electron.taken.add("Control+Alt+2");
    expect(() => quickStart.setShortcut("Control+Alt+2")).toThrow("⌃⌥2 is used by another app.");
    expect([...electron.shortcuts.keys()]).toEqual(["Command+Shift+K"]);
  });

  it("turns off, and stays off on the next launch", () => {
    const settings = memorySettings();
    setup({}, settings).quickStart.setShortcut(null);
    expect(electron.shortcuts.size).toBe(0);
    expect(settings.values.get(QUICK_START_KEY)).toBe("");
    expect(setup({}, settings).quickStart.shortcut()).toEqual({
      accelerator: null,
      label: null,
      registered: false,
    });
  });

  it("lets the key through while Settings records a new one", () => {
    const { quickStart } = setup();
    quickStart.setRecording(true);
    expect(electron.shortcuts.size).toBe(0);
    quickStart.setRecording(false);
    expect([...electron.shortcuts.keys()]).toEqual(["Alt+Space"]);
  });
});

describe("changeQuickStartKey", () => {
  const key = (
    code: string,
    mods: Partial<Record<"meta" | "ctrl" | "alt" | "shift", boolean>>,
  ) => ({
    code,
    meta: false,
    ctrl: false,
    alt: false,
    shift: false,
    ...mods,
  });

  it("takes a usable key, and null turns the key off", () => {
    const { quickStart } = setup();
    expect(changeQuickStartKey(quickStart, key("KeyK", { meta: true, shift: true }))).toEqual({
      shortcut: { accelerator: "Shift+Command+K", label: "⇧⌘K", registered: true },
      refused: null,
    });
    expect(changeQuickStartKey(quickStart, null).shortcut.accelerator).toBeNull();
  });

  it("refuses a key without ⌘, ⌃ or ⌥, ⌥D, or a held key, and the old key works again", () => {
    const { quickStart } = setup();
    quickStart.setRecording(true);
    expect(changeQuickStartKey(quickStart, key("KeyA", {})).refused).toEqual({
      reason: "needs-modifier",
    });
    expect([...electron.shortcuts.keys()]).toEqual(["Alt+Space"]);

    quickStart.setRecording(true);
    expect(changeQuickStartKey(quickStart, key("KeyD", { alt: true })).refused).toEqual({
      reason: "reserved",
      label: "⌥D",
    });
    expect([...electron.shortcuts.keys()]).toEqual(["Alt+Space"]);

    electron.taken.add("Control+Alt+2");
    quickStart.setRecording(true);
    const change = changeQuickStartKey(quickStart, key("Digit2", { ctrl: true, alt: true }));
    expect(change.refused).toEqual({ reason: "taken", label: "⌃⌥2" });
    expect(change.shortcut).toMatchObject({ accelerator: "Alt+Space", registered: true });
  });
});

describe("the box", () => {
  it("starts the helper at once, and opens it with the last chats while fresh ones load", async () => {
    const { helper, helpers } = setup();
    expect(helpers).toHaveLength(1);
    press();
    await flush();
    expect(helper().written[0]).toMatchObject({
      type: "show",
      chats: [],
      strings: { mainChat: "Main chat", placeholderIn: "Message in {name}" },
      logo: "/Applications/Rome.app/Contents/Resources/tray/trayTemplate@2x.png",
    });
    expect(helper().written[1]).toEqual({
      type: "chats",
      chats: [
        { id: "concierge", name: "Main chat", main: true },
        { id: "t1", name: "Travel", main: false },
      ],
    });
    press();
    expect(helper().written.at(-1)).toEqual({ type: "hide" });
  });

  it("speaks the app's language", async () => {
    const { helper } = setup({ locale: () => "zh-Hans" });
    press();
    await flush();
    expect(helper().written[0]).toMatchObject({ strings: { mainChat: "主对话" } });
  });

  it("knows the box closed itself, so the next press opens it again", async () => {
    const { helper } = setup();
    press();
    await flush();
    helper().say({ type: "visible", visible: false });
    await flush();
    press();
    expect(helper().written.filter((m) => m.type === "show")).toHaveLength(2);
  });

  it("shows the main window instead while the Rome needs the user, or without the helper", () => {
    const notReady = setup({ isReady: () => false });
    press();
    expect(notReady.deps.showMainWindow).toHaveBeenCalledOnce();
    expect(notReady.helper().written).toEqual([]);

    electron.shortcuts.clear();
    const noHelper = setup({ helperPath: null });
    press();
    expect(noHelper.deps.showMainWindow).toHaveBeenCalledOnce();
    expect(noHelper.helpers).toHaveLength(0);
  });

  it("hides and shows the main window when the Rome no longer knows the session", async () => {
    const { helper, deps } = setup({ fetch: async () => new Response("{}", { status: 401 }) });
    press();
    await flush();
    expect(helper().written.at(-1)).toEqual({ type: "hide" });
    expect(deps.showMainWindow).toHaveBeenCalledOnce();
  });

  it("starts the helper again after it quits", async () => {
    const { helper, helpers } = setup();
    helper().exit();
    press();
    await flush();
    expect(helpers).toHaveLength(2);
    expect(helper().written[0]).toMatchObject({ type: "show" });
  });
});

describe("sending", () => {
  const sent = (fetch: ReturnType<typeof setup>["fetch"]) =>
    fetch.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([url, init]) => ({ url, text: (init?.body as FormData).get("text") }));

  it("sends to the main chat and opens it", async () => {
    const { helper, fetch, deps } = setup();
    press();
    await flush();
    helper().say({ type: "send", chatId: "", main: true, text: "Book a table" });
    await flush();
    expect(sent(fetch)).toEqual([
      { url: `${ORIGIN}/api/chat/sessions/concierge/turns`, text: "Book a table" },
    ]);
    expect(helper().written.at(-1)).toEqual({ type: "result", ok: true });
    expect(deps.openChat).toHaveBeenCalledExactlyOnceWith("/message");
  });

  it("finds the main chat first when the list has not loaded", async () => {
    const { helper, fetch } = setup();
    helper().say({ type: "send", chatId: "", main: true, text: "hi" });
    await flush();
    expect(sent(fetch)).toEqual([
      { url: `${ORIGIN}/api/chat/sessions/concierge/turns`, text: "hi" },
    ]);
  });

  it("sends to a picked topic chat and opens it", async () => {
    const { helper, deps } = setup();
    helper().say({ type: "send", chatId: "t1", main: false, text: "Flights?" });
    await flush();
    expect(deps.openChat).toHaveBeenCalledExactlyOnceWith("/chat/t1");
  });

  it("tells the box when a message was not sent, and opens nothing", async () => {
    const { helper, deps } = setup({
      fetch: async (_url, init) =>
        init?.method === "POST" ? new Response("{}", { status: 503 }) : Response.json(CHATS),
    });
    helper().say({ type: "send", chatId: "t1", main: false, text: "hi" });
    await flush();
    expect(helper().written.at(-1)).toEqual({
      type: "result",
      ok: false,
      message: "Couldn't send. Try again.",
    });
    expect(deps.openChat).not.toHaveBeenCalled();
  });
});
