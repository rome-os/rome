import { beforeEach, describe, expect, it, rs } from "@rstest/core";

const electron = rs.hoisted(() => ({
  windows: [] as FakeWindow[],
  serve: null as null | ((request: Request) => Promise<Response>),
  open: null as null | ((event: unknown, view: unknown) => unknown),
  fetch: rs.fn(),
}));

interface FakeWindow {
  options: Record<string, unknown>;
  loadURL: ReturnType<typeof rs.fn>;
  show: ReturnType<typeof rs.fn>;
  restore: ReturnType<typeof rs.fn>;
  emit(event: string): void;
}

rs.mock("electron", () => ({
  BrowserWindow: class {
    static fromWebContents(): unknown {
      return { getBounds: () => ({ x: 100, y: 100, width: 1280, height: 820 }) };
    }
    listeners = new Map<string, () => void>();
    webContents = { setWindowOpenHandler: rs.fn(), on: rs.fn() };
    loadURL = rs.fn(async () => {});
    show = rs.fn();
    restore = rs.fn();
    isMinimized = () => true;
    getNormalBounds = () => ({ x: 5, y: 6, width: 700, height: 500 });
    on = (event: string, listener: () => void) => this.listeners.set(event, listener);
    once = this.on;
    emit = (event: string) => this.listeners.get(event)?.();
    constructor(public options: Record<string, unknown>) {
      electron.windows.push(this as unknown as FakeWindow);
    }
  },
  ipcMain: {
    handle: (_channel: string, handler: typeof electron.open) => {
      electron.open = handler;
    },
  },
  protocol: {
    handle: (_scheme: string, handler: typeof electron.serve) => {
      electron.serve = handler;
    },
  },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  session: { defaultSession: { fetch: electron.fetch } },
  shell: { openExternal: rs.fn() },
}));
rs.mock("./logger", () => ({ createLogger: () => ({ warn: rs.fn() }) }));

import { fitOnDisplay, pictureAddress, setupPictureWindow } from "./picture-window";

const ORIGIN = "https://ray.romeos.cc";
const from = (url: string) => ({ senderFrame: { url, parent: null }, sender: {} });
const view = (...srcs: string[]) => ({
  pictures: srcs.map((src) => ({ src, alt: "A picture" })),
  index: 0,
  dark: true,
  theme: "ember",
});
const open = (value: unknown, url = `${ORIGIN}/chat`) => electron.open!(from(url), value);
const ask = (path: string, init?: RequestInit) =>
  electron.serve!(new Request(`rome-pictures://app${path}`, init));
const shownBy = (window: FakeWindow) =>
  JSON.parse(decodeURIComponent((window.loadURL.mock.lastCall![0] as string).split("#")[1]!));

beforeEach(() => {
  electron.windows.length = 0;
  electron.fetch.mockReset();
  electron.fetch.mockImplementation(
    async () => new Response("bytes", { headers: { "Content-Type": "image/png" } }),
  );
  setupPictureWindow({ instanceOrigin: () => ORIGIN, locale: () => "zh-Hans" });
});

describe("the picture window", () => {
  it("opens one window and shows the next pictures in it", () => {
    open(view("/api/assets/a.png"));
    open(view("/api/assets/b.png"));
    expect(electron.windows).toHaveLength(1);
    const [window] = electron.windows as [FakeWindow];
    expect(shownBy(window)).toMatchObject({
      pictures: [{ src: "/api/assets/b.png" }],
      locale: "zh-Hans",
    });
    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.show).toHaveBeenCalledOnce();
  });

  it("gives a new address when the same picture is opened again", () => {
    open(view("/api/assets/a.png"));
    open(view("/api/assets/a.png"));
    const [first, second] = electron.windows[0]!.loadURL.mock.calls;
    expect(first![0]).not.toBe(second![0]);
  });

  it("opens again where it was closed, with no preload", () => {
    open(view("/api/assets/a.png"));
    electron.windows[0]!.emit("close");
    electron.windows[0]!.emit("closed");
    open(view("/api/assets/a.png"));
    expect(electron.windows[1]!.options).toMatchObject({ x: 5, y: 6, width: 700, height: 500 });
    expect(electron.windows[1]!.options.webPreferences).not.toHaveProperty("preload");
  });

  it("opens for the open Rome's page alone", () => {
    for (const url of ["https://evil.example/", "file:///Rome.app/audit.html"])
      expect(() => open(view("/api/assets/a.png"), url)).toThrow("not available to this page");
    expect(electron.windows).toHaveLength(0);
  });

  it("refuses a picture only the dashboard's page can read", () => {
    expect(() => open(view("blob:https://ray.romeos.cc/1"))).toThrow();
    expect(() => open(view("data:image/png;base64,AA=="))).toThrow();
    expect(electron.windows).toHaveLength(0);
  });
});

describe("what the window's page can load", () => {
  it("fetches the pictures it was opened with from the Rome, at any width", async () => {
    open(view("/api/projects/asset?path=a%20b.png", `${ORIGIN}/api/assets/c.png`));
    for (const path of [
      "/api/projects/asset?path=a%20b.png",
      "/api/projects/asset?path=a%20b.png&w=900",
      "/api/assets/c.png?w=2048",
    ])
      expect((await ask(path)).status).toBe(200);
    expect(electron.fetch.mock.calls.map(([url]) => url)).toEqual([
      `${ORIGIN}/api/projects/asset?path=a%20b.png`,
      `${ORIGIN}/api/projects/asset?path=a%20b.png&w=900`,
      `${ORIGIN}/api/assets/c.png?w=2048`,
    ]);
  });

  it("asks the Rome for nothing else, not even a picture shown before", async () => {
    open(view("/api/assets/a.png"));
    open(view("/api/assets/b.png"));
    for (const path of ["/api/assets/a.png", "/api/chat/sessions", "/api/assets/b.png?download=1"])
      expect((await ask(path)).status).toBe(404);
    expect((await ask("/api/assets/b.png", { method: "POST" })).status).toBe(405);
    expect(electron.fetch).not.toHaveBeenCalled();
  });

  it("hands on nothing that is not a picture", async () => {
    open(view("/api/assets/a.png"));
    electron.fetch.mockResolvedValueOnce(Response.json({ secret: 1 }));
    expect((await ask("/api/assets/a.png")).status).toBe(415);
    electron.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await ask("/api/assets/a.png")).status).toBe(401);
  });

  it("serves no file outside the bundled pages", async () => {
    for (const path of [
      "/..%2f..%2fpackage.json",
      "/%2e%2e%2f%2e%2e%2fmain%2findex.js",
      "/none.js",
    ])
      expect((await ask(path)).status).toBe(404);
  });
});

it("keeps web addresses and makes the Rome's own relative", () => {
  expect(pictureAddress(`${ORIGIN}/api/assets/a.png#x`, ORIGIN)).toBe("/api/assets/a.png");
  expect(pictureAddress("//cdn.example/a.png", ORIGIN)).toBe("https://cdn.example/a.png");
});

it("keeps the window on its display", () => {
  const area = { x: 0, y: 25, width: 1000, height: 600 };
  expect(fitOnDisplay({ x: 900, y: -50, width: 960, height: 720 }, area)).toEqual({
    x: 40,
    y: 25,
    width: 960,
    height: 600,
  });
});
