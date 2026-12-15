// Opens the development build on a Windows runner against the static mock
// dashboard (`pnpm build:web:mock`) and saves what it shows: the welcome
// guide's This PC step, then the dashboard in light and in dark mode, then with
// a message unread. Each screen is saved twice, the page alone and the whole
// screen, since the window buttons the system draws over the title bar and the
// taskbar are not part of the page.
//
//   node packages/desktop/scripts/windows-smoke.mjs <dist-mock dir> <output dir>
//
// Fails when a screen does not show up, or when the window buttons do not
// follow the dashboard's theme.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The dashboard's Playwright, so the desktop package needs no copy of its own.
const { _electron: electron } = createRequire(join(desktopRoot, "..", "web", "package.json"))(
  "@playwright/test",
);
const [mockArg, outArg] = process.argv.slice(2);
if (!mockArg || !outArg) {
  console.error("Usage: windows-smoke.mjs <dist-mock dir> <output dir>");
  process.exit(2);
}
const mockDir = resolve(mockArg);
const outDir = resolve(outArg);
mkdirSync(outDir, { recursive: true });

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

// The SPA's routes fall back to its index page; MSW answers /api in the page.
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname);
  let file = join(mockDir, path);
  if (!file.startsWith(mockDir) || !existsSync(file) || statSync(file).isDirectory()) {
    file = join(mockDir, "index.html");
  }
  response.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "service-worker-allowed": "/",
  });
  response.end(readFileSync(file));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;

/** The whole screen, through .NET, into `path`. */
function screenCapture(path) {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen",
    "$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height",
    "$graphics = [System.Drawing.Graphics]::FromImage($bitmap)",
    "$graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bitmap.Size)",
    `$bitmap.Save('${path.replaceAll("'", "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
  ].join("; ");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

const electronPath = createRequire(join(desktopRoot, "package.json"))("electron");
const app = await electron.launch({
  executablePath: electronPath,
  args: [desktopRoot],
  env: { ...process.env, ROME_DESKTOP_DASHBOARD_URL: origin },
});

let failed = false;
try {
  const page = await app.firstWindow();
  // The runner's screen is small: the window fills its work area, so the
  // buttons at its right end show.
  await app.evaluate(({ BrowserWindow, screen }) => {
    const [window] = BrowserWindow.getAllWindows();
    window?.setBounds(screen.getPrimaryDisplay().workArea);
    window?.show();
    window?.focus();
  });

  const save = async (name) => {
    await page.waitForTimeout(1500);
    await page.screenshot({ path: join(outDir, `${name}-page.png`) });
    screenCapture(join(outDir, `${name}-screen.png`));
    console.log(`Saved ${name}`);
  };
  const overlaySymbol = () =>
    page.evaluate(() =>
      document.querySelector('meta[name="theme-color"]')?.getAttribute("content"),
    );

  // A first run on Windows ends on This PC, with the device switch alone.
  await page.getByRole("heading", { name: "This PC", exact: true }).waitFor({ timeout: 60_000 });
  if (await page.getByText("Microphone").count()) throw new Error("This PC shows Mac permissions");
  await save("1-this-pc");

  await page.getByRole("button", { name: "Open Rome" }).click();
  await page.waitForURL(`${origin}/**`, { timeout: 60_000 });
  await page.locator("[data-app-titlebar]").waitFor({ timeout: 60_000 });
  const titlebar = await page.evaluate(() => {
    const end = document.querySelector("[data-titlebar-end]");
    return {
      controls: getComputedStyle(document.documentElement)
        .getPropertyValue("--rome-window-controls-width")
        .trim(),
      endWidth: end?.getBoundingClientRect().width ?? 0,
      platform: document.documentElement.className,
    };
  });
  console.log("Title bar:", JSON.stringify(titlebar));
  if (!(titlebar.endWidth > 80))
    throw new Error("The title bar leaves no room for the window buttons");
  await save("2-dashboard-light");
  const light = await overlaySymbol();

  await page.evaluate(() => localStorage.setItem("rome-theme", "dark"));
  await page.reload();
  await page.locator("[data-app-titlebar]").waitFor({ timeout: 60_000 });
  await save("3-dashboard-dark");
  const dark = await overlaySymbol();
  console.log(`theme-color: light ${light}, dark ${dark}`);
  if (!light || !dark || light === dark) throw new Error("theme-color did not follow the theme");

  // The mock dashboard has nothing unread, so the page reports a count the way
  // a Rome's dashboard does: the taskbar button then carries its dot.
  await page.evaluate(() =>
    window.rome.tray.setChats(
      [{ id: "main", name: "Main chat", main: true, unread: 3, pinnedAt: null, activityAt: null }],
      3,
    ),
  );
  await save("4-unread");
} catch (error) {
  failed = true;
  console.error(error);
  try {
    screenCapture(join(outDir, "failure-screen.png"));
  } catch {}
} finally {
  await app.close().catch(() => {});
  server.close();
}
process.exit(failed ? 1 : 0);
