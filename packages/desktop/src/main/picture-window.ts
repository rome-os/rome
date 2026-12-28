import { readFile } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { BrowserWindow, protocol, type Rectangle, screen, session, shell } from "electron";
import { z } from "zod";
import { handleFromInstance } from "./ipc-trust";
import type { DesktopLocale } from "./locale";
import { createLogger } from "./logger";

const log = createLogger("pictures");

const SCHEME = "rome-pictures";
const PAGE = `${SCHEME}://app/pictures.html`;
const RENDERER_DIR = join(__dirname, "..", "..", "src", "renderer");
const DEFAULT_SIZE = { width: 960, height: 720 };

/** What the bundled page is made of. */
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const viewSchema = z.object({
  pictures: z
    .array(z.object({ src: z.string().min(1).max(8192), alt: z.string() }))
    .min(1)
    .max(500),
  index: z.number().int().min(0),
  dark: z.boolean(),
  theme: z.string().max(64),
});

/**
 * Makes `rome-pictures:` an origin like a website's, so the page can load its
 * scripts, ask a picture's size and save one. Electron takes it only before the
 * app is ready.
 */
export function registerPictureScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
    },
  ]);
}

/** `path` without the thumbnail width a viewer adds, so each size of a picture is one key. */
function pictureKey(path: string): string {
  const url = new URL(path, PAGE);
  url.searchParams.delete("w");
  return `${url.pathname}${url.search}`;
}

/**
 * The address the page loads `src` from: a path for one of the Rome's own
 * pictures, which the app fetches, and the web address for any other. Throws
 * for an address only the dashboard's page can read, such as `blob:`.
 */
export function pictureAddress(src: string, origin: string): string {
  const url = new URL(src, origin);
  // First, since a `blob:` address has the origin of the page that made it.
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error("This picture can only be shown in its page");
  return url.origin === origin ? `${url.pathname}${url.search}` : url.href;
}

/** `bounds` moved, and shrunk where it must, to lie on the display it is mostly on. */
export function fitOnDisplay(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return {
    width,
    height,
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
  };
}

/** A window of the default size, centred over `opener`. */
function centredOn(opener: Rectangle): Rectangle {
  return {
    ...DEFAULT_SIZE,
    x: Math.round(opener.x + (opener.width - DEFAULT_SIZE.width) / 2),
    y: Math.round(opener.y + (opener.height - DEFAULT_SIZE.height) / 2),
  };
}

async function bundledFile(pathname: string): Promise<Response> {
  const file = join(RENDERER_DIR, decodeURIComponent(pathname));
  const type = CONTENT_TYPES[extname(file)];
  if (!file.startsWith(RENDERER_DIR + sep) || !type) return new Response(null, { status: 404 });
  try {
    return new Response(new Uint8Array(await readFile(file)), {
      headers: { "Content-Type": type },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}

/**
 * The window a chat's pictures open in, apart from the chat. There is one: the
 * next picture opened takes it over. Its page is the app's own, so it opens
 * without loading the dashboard. The page holds no session, so the app fetches
 * the Rome's pictures for it, and only those it was opened with. It has no
 * preload and no way to call the app.
 */
export function setupPictureWindow(options: {
  instanceOrigin: () => string | null;
  locale: () => DesktopLocale;
}): void {
  let window: BrowserWindow | null = null;
  let bounds: Rectangle | null = null;
  let shown: { origin: string; pictures: Set<string> } | null = null;
  let opened = 0;

  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (!shown?.pictures.has(pictureKey(`${url.pathname}${url.search}`)))
      return bundledFile(url.pathname);
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405 });
    const answer = await session.defaultSession.fetch(
      `${shown.origin}${url.pathname}${url.search}`,
      { method: request.method, signal: request.signal },
    );
    const type = answer.headers.get("Content-Type") ?? "";
    if (!answer.ok || !type.startsWith("image/"))
      return new Response(null, { status: answer.ok ? 415 : answer.status });
    const headers = new Headers({ "Content-Type": type });
    const length = answer.headers.get("Content-Length");
    // The length of a compressed answer is not that of the picture handed on.
    if (length && !answer.headers.has("Content-Encoding")) headers.set("Content-Length", length);
    return new Response(answer.body, { headers });
  });

  const create = (opener: BrowserWindow | null, dark: boolean): BrowserWindow => {
    const wanted = bounds ?? centredOn(opener?.getBounds() ?? screen.getPrimaryDisplay().workArea);
    const win = new BrowserWindow({
      ...fitOnDisplay(wanted, screen.getDisplayMatching(wanted).workArea),
      minWidth: 360,
      minHeight: 320,
      title: "Rome",
      show: false,
      backgroundColor: dark ? "#000000" : "#ffffff",
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    win.once("ready-to-show", () => win.show());
    // Saving a picture from another site opens it in the system browser.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
      return { action: "deny" };
    });
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.on("close", () => {
      bounds = win.getNormalBounds();
    });
    win.on("closed", () => {
      if (window === win) window = null;
    });
    return win;
  };

  handleFromInstance("pictures:open", options.instanceOrigin, (event, value) => {
    const view = viewSchema.parse(value);
    const origin = options.instanceOrigin();
    if (!origin) throw new Error("No Rome is open");
    const pictures = view.pictures.map(({ src, alt }) => ({
      src: pictureAddress(src, origin),
      alt,
    }));
    shown = {
      origin,
      pictures: new Set(
        pictures.filter(({ src }) => src.startsWith("/")).map(({ src }) => pictureKey(src)),
      ),
    };
    // `opened` makes each address new, so opening the same picture again goes
    // back to it after the window was paged on.
    opened += 1;
    const hash = encodeURIComponent(
      JSON.stringify({ ...view, pictures, locale: options.locale(), opened }),
    );
    const reused = window !== null;
    window ??= create(BrowserWindow.fromWebContents(event.sender), view.dark);
    window.loadURL(`${PAGE}#${hash}`).catch((error: unknown) => {
      log.warn(`The picture window did not load: ${String(error)}`);
    });
    if (!reused) return;
    if (window.isMinimized()) window.restore();
    window.show();
  });
}
