// Renders every board of the token board to a PNG at its board size, with a
// headless Chrome or Chromium. The images are for review and PRs; they are not
// tracked, since a font or a browser version changes their pixels.
//
//   pnpm tokens:images [--board <artboard dir>] [--out <dir>] [--only <id-prefix>]
//
// Set CHROME to the browser's binary when it is not in a usual place.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BOARD_DIR, REPO } from "./generate.ts";

const CANDIDATES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

function chrome(): string {
  const found = CANDIDATES.find((p) => p && existsSync(p));
  if (!found) throw new Error("No Chrome or Chromium found. Set CHROME to its binary.");
  return found;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const board = resolve(REPO, arg("--board") ?? BOARD_DIR);
const out = resolve(arg("--out") ?? join(board, "images"));
const only = arg("--only");
const canvas = JSON.parse(readFileSync(join(board, "canvas.json"), "utf8")) as {
  boards: Record<string, { file: string; w: number; h: number }>;
};
mkdirSync(out, { recursive: true });
const bin = chrome();
let count = 0;
for (const [id, b] of Object.entries(canvas.boards)) {
  if (only && !id.startsWith(only)) continue;
  const png = join(out, `${id}.png`);
  // A headless Chrome now and then exits before it writes the file, so each board gets three tries.
  let error = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    rmSync(png, { force: true });
    const profile = mkdtempSync(join(tmpdir(), "rome-tokens-chrome-"));
    const run = spawnSync(
      bin,
      [
        "--headless=new",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        `--user-data-dir=${profile}`,
        `--window-size=${b.w},${b.h}`,
        `--screenshot=${png}`,
        pathToFileURL(join(board, b.file)).href,
      ],
      { stdio: "pipe" },
    );
    rmSync(profile, { recursive: true, force: true });
    if (run.status === 0 && existsSync(png)) break;
    error = run.stderr.toString().slice(-400);
  }
  if (!existsSync(png)) throw new Error(`Rendering ${id} failed: ${error}`);
  count += 1;
}
console.log(`${count} images in ${out}`);
