import { EventEmitter } from "events";
import { join } from "node:path";
import { describe, expect, it, rs } from "@rstest/core";

const menuEvents = rs.hoisted(() => [] as EventEmitter[]);
const menus = rs.hoisted(() => [] as Electron.MenuItemConstructorOptions[][]);
const setContextMenu = rs.hoisted(() => rs.fn());
const setTitle = rs.hoisted(() => rs.fn());
const trayOn = rs.hoisted(() => rs.fn());
const setBadge = rs.hoisted(() => rs.fn());
const setToolTip = rs.hoisted(() => rs.fn());

rs.mock("electron", () => ({
  app: { on: rs.fn(), dock: { setBadge } },
  Menu: {
    buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
      menus.push(template);
      const events = new EventEmitter();
      menuEvents.push(events);
      return events;
    },
  },
  Tray: class {
    setToolTip = setToolTip;
    setContextMenu = setContextMenu;
    setTitle = setTitle;
    on = trayOn;
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer: () => ({ setTemplateImage() {} }),
  },
  Notification: class {},
}));
rs.mock("./lifecycle", () => ({ isQuitting: () => false, requestStopAndQuit: rs.fn() }));
rs.mock("node:fs", () => ({ existsSync: () => true }));
rs.mock("./logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: rs.fn() }),
}));

// The tray reads the macOS version for menu item badges.
Object.defineProperty(process, "platform", { value: "darwin" });
Object.assign(process, { getSystemVersion: () => "15.0" });

import type { DesktopLocale } from "./locale";
import { requestStopAndQuit } from "./lifecycle";
import { setupTray, trayIconCandidates, trayMenuTemplate } from "./tray";
import type { TrayChat } from "./tray-chats";

function chat(fields: Partial<TrayChat> & Pick<TrayChat, "id">): TrayChat {
  return {
    name: fields.id,
    main: false,
    unread: 0,
    pinnedAt: null,
    activityAt: null,
    ...fields,
  };
}

const actions = { openChat: rs.fn(), openRome: rs.fn() };

describe("trayMenuTemplate", () => {
  it("lists the main chat and pinned chats, then unread ones, each with its count, then Quit Rome", () => {
    const template = trayMenuTemplate(
      [
        chat({ id: "main", name: "Main chat", main: true, unread: 2 }),
        chat({ id: "dev", name: "Rome dev", pinnedAt: "2026-12-01T00:00:00Z", unread: 5 }),
        chat({ id: "trip", name: "Travel", unread: 120, activityAt: "2026-12-09T00:00:00Z" }),
        chat({ id: "read", name: "Read and not pinned" }),
      ],
      actions,
    );
    expect(template.map(({ label, type }) => label ?? type)).toEqual([
      "Main chat",
      "Rome dev",
      "separator",
      "Travel",
      "separator",
      "Quit Rome",
    ]);
    expect(template.map((item) => item.badge?.content)).toEqual([
      "2",
      "5",
      undefined,
      "99+",
      undefined,
      undefined,
    ]);

    template[3]?.click?.({} as never, undefined, {} as never);
    expect(actions.openChat).toHaveBeenCalledWith(expect.objectContaining({ id: "trip" }));
    template[5]?.click?.({} as never, undefined, {} as never);
    expect(requestStopAndQuit).toHaveBeenCalled();
  });

  it("offers Open Rome when there are no chats to list", () => {
    for (const chats of [null, []]) {
      const template = trayMenuTemplate(chats, actions, { locale: "zh-Hans" });
      expect(template.map(({ label, type }) => label ?? type)).toEqual([
        "打开 Rome",
        "separator",
        "退出 Rome",
      ]);
    }
  });

  it("leaves no empty group when nothing is pinned or unread", () => {
    const template = trayMenuTemplate(
      [chat({ id: "main", name: "Main chat", main: true })],
      actions,
    );
    expect(template.map(({ label, type }) => label ?? type)).toEqual([
      "Main chat",
      "separator",
      "Quit Rome",
    ]);
    expect(template[0]?.badge).toBeUndefined();
  });

  it("puts the count in the label where rows cannot carry a badge", () => {
    const template = trayMenuTemplate(
      [
        chat({ id: "main", name: "Main chat", main: true, unread: 3 }),
        chat({ id: "dev", pinnedAt: "x" }),
      ],
      actions,
      { badges: false },
    );
    expect(template.slice(0, 2).map(({ label, badge }) => [label, badge])).toEqual([
      ["Main chat (3)", undefined],
      ["dev", undefined],
    ]);
  });

  it("offers Point and Chat above Quit Rome, printing its key without holding it", () => {
    const pointChat = rs.fn();
    const template = trayMenuTemplate(
      [chat({ id: "main", name: "Main chat", main: true })],
      { ...actions, pointChat },
      { pointChatKey: "Alt+Shift+Space" },
    );
    expect(template.map(({ label, type }) => label ?? type)).toEqual([
      "Main chat",
      "separator",
      "Point and Chat",
      "separator",
      "Quit Rome",
    ]);
    expect(template[2]).toMatchObject({
      accelerator: "Alt+Shift+Space",
      registerAccelerator: false,
    });
    template[2]?.click?.({} as never, undefined, {} as never);
    expect(pointChat).toHaveBeenCalledOnce();

    const off = trayMenuTemplate(null, { ...actions, pointChat }, { pointChatKey: null });
    expect(off[2]).toMatchObject({ label: "Point and Chat" });
    expect(off[2]?.accelerator).toBeUndefined();
  });

  it("puts the app's own items above Quit Rome where no app menu holds them", () => {
    const template = trayMenuTemplate(null, actions, {
      appItems: [{ label: "Settings…" }, { label: "Updates", submenu: [] }],
    });
    expect(template.map(({ label, type }) => label ?? type)).toEqual([
      "Open Rome",
      "separator",
      "Settings…",
      "Updates",
      "separator",
      "Quit Rome",
    ]);
  });

  it("keeps Quit Rome off while the app quits", () => {
    expect(trayMenuTemplate(null, actions, { quitting: true }).at(-1)?.enabled).toBe(false);
  });
});

describe("setupTray", () => {
  it("shows the Rome's count beside the icon and on the Dock, and opens a chat by its path", async () => {
    let chats: TrayChat[] | null = null;
    let count: number | null = null;
    const openChat = rs.fn(async () => {});
    const tray = setupTray({
      showMainWindow: rs.fn(async () => {}),
      openChat,
      chats: () => chats,
      count: () => count,
    });
    expect(setTitle).toHaveBeenLastCalledWith("", { fontType: "monospacedDigit" });
    expect(setBadge).toHaveBeenLastCalledWith("");

    // The rows show each chat's count; the icon shows the Rome's own sum, not theirs.
    chats = [
      chat({ id: "main", name: "Main chat", main: true, unread: 2 }),
      chat({ id: "0193a1b2-topic", name: "Topic", unread: 3 }),
    ];
    tray.refresh();
    expect(setBadge).toHaveBeenLastCalledWith("");
    count = 6;
    tray.refresh();
    expect(setTitle).toHaveBeenLastCalledWith("6", { fontType: "monospacedDigit" });
    expect(setBadge).toHaveBeenLastCalledWith("6");

    const template = menus.at(-1)!;
    template[0]?.click?.({} as never, undefined, {} as never);
    template[2]?.click?.({} as never, undefined, {} as never);
    expect(openChat.mock.calls).toEqual([["/message"], ["/chat/0193a1b2-topic"]]);
    // A click opens the menu alone, so the window does not come forward behind it.
    expect(trayOn).not.toHaveBeenCalledWith("click", expect.anything());

    count = 120;
    tray.refresh();
    expect(setBadge).toHaveBeenLastCalledWith("99+");
    count = 0;
    tray.refresh();
    expect(setBadge).toHaveBeenLastCalledWith("");
  });

  it("applies a refresh that arrives while the menu is open once it closes", () => {
    let chats: TrayChat[] = [chat({ id: "main", name: "Main chat", main: true })];
    const tray = setupTray({
      showMainWindow: rs.fn(),
      openChat: rs.fn(),
      chats: () => chats,
      count: () => null,
    });
    const open = menuEvents.at(-1)!;
    open.emit("menu-will-show");
    setContextMenu.mockClear();

    chats = [chat({ id: "main", name: "Main chat", main: true, unread: 1 })];
    tray.refresh();
    expect(setContextMenu).not.toHaveBeenCalled();

    open.emit("menu-will-close");
    expect(setContextMenu).toHaveBeenCalledTimes(1);
    expect(menus.at(-1)?.[0]?.badge).toEqual({ content: "1" });
  });

  it("rebuilds the menu in each resolved locale as the locale changes", () => {
    let locale: DesktopLocale = "en";
    let notify = () => {};
    setupTray({
      showMainWindow: rs.fn(),
      openChat: rs.fn(),
      chats: () => null,
      count: () => null,
      locale: {
        resolve: () => locale,
        onChange: (listener) => {
          notify = () => listener(locale);
          return () => {};
        },
      },
    });
    const labels = () => menus.at(-1)?.map(({ label }) => label);
    expect(labels()).toEqual(["Open Rome", undefined, "Quit Rome"]);
    for (const [next, open, quit] of [
      ["zh-Hans", "打开 Rome", "退出 Rome"],
      ["zh-Hant", "打開 Rome", "結束 Rome"],
      ["ja", "Rome を開く", "Rome を終了"],
    ] as const) {
      locale = next;
      notify();
      expect(labels()).toEqual([open, undefined, quit]);
    }
  });
});

describe("on Windows", () => {
  const onPlatform = (platform: NodeJS.Platform, run: () => void) => {
    const was = process.platform;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      run();
    } finally {
      Object.defineProperty(process, "platform", { value: was });
    }
  };

  it("shows the app's icon from the package, then from build/", () => {
    const dir = join("/src", "packages", "desktop", "dist", "main");
    expect(trayIconCandidates("win32", "/Rome/resources", dir)).toEqual([
      join("/Rome/resources", "tray", "icon.ico"),
      join(dir, "..", "..", "..", "build", "icon.ico"),
      join(dir, "..", "..", "build", "icon.ico"),
    ]);
    expect(trayIconCandidates("darwin", undefined, dir)).toEqual([
      join(dir, "..", "..", "..", "build", "tray", "trayTemplate.png"),
      join(dir, "..", "..", "build", "tray", "trayTemplate.png"),
    ]);
  });

  it("says the count in the tooltip and the taskbar, opens the window on a click, and lists the app's items", () => {
    onPlatform("win32", () => {
      let count: number | null = null;
      const showCount = rs.fn();
      const showMainWindow = rs.fn(async () => {});
      const onMenuWillShow = rs.fn();
      setBadge.mockClear();
      trayOn.mockClear();
      const tray = setupTray({
        showMainWindow,
        openChat: rs.fn(),
        chats: () => null,
        count: () => count,
        showCount,
        appItems: () => [{ label: "Settings…" }],
        onMenuWillShow,
      });
      expect(setToolTip).toHaveBeenLastCalledWith("Rome");
      expect(showCount).toHaveBeenLastCalledWith(null);
      count = 4;
      tray.refresh();
      expect(setToolTip).toHaveBeenLastCalledWith("Rome · 4 unread");
      expect(showCount).toHaveBeenLastCalledWith("4");
      expect(setBadge).not.toHaveBeenCalled();
      expect(menus.at(-1)?.map(({ label, type }) => label ?? type)).toEqual([
        "Open Rome",
        "separator",
        "Settings…",
        "separator",
        "Quit Rome",
      ]);

      menuEvents.at(-1)!.emit("menu-will-show");
      expect(onMenuWillShow).toHaveBeenCalledOnce();
      const click = trayOn.mock.calls.find(([event]) => event === "click")?.[1] as () => void;
      click();
      expect(showMainWindow).toHaveBeenCalledOnce();
    });
  });
});
