/**
 * Compiles the quick start box and Point and Chat, one native macOS helper, to
 * native/rome-quick-start. The packaged app carries it in Resources/native/
 * (see electron-builder.yml) and src/main/quick-start starts it. Off macOS, or
 * without the Swift compiler, nothing is built and the app runs without either.
 */
import { spawnSync } from "child_process";
import { mkdirSync, readdirSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const QUICK_START_SOURCES = [
  resolve(root, "swift/QuickStartPanel.swift"),
  ...readdirSync(resolve(root, "swift/point-chat"))
    .filter((name) => name.endsWith(".swift"))
    .sort()
    .map((name) => resolve(root, "swift/point-chat", name)),
  // The apps Computer Use never reads are the apps Point and Chat never picks.
  resolve(root, "swift/computer-use/BlockedApps.swift"),
];
export const QUICK_START_BINARY = resolve(root, "native/rome-quick-start");

/** The macOS the app supports (electron-builder.yml `minimumSystemVersion`). */
const MINIMUM_MACOS = "13.0";

/** The macOS SDK version an Xcode builds against, or 0 when it can't say. */
function sdkVersion(developerDir) {
  const result = spawnSync("xcrun", ["--sdk", "macosx", "--show-sdk-version"], {
    encoding: "utf8",
    env: developerDir ? { ...process.env, DEVELOPER_DIR: developerDir } : process.env,
  });
  return result.status === 0 ? Number.parseFloat(result.stdout) || 0 : 0;
}

/**
 * An Xcode whose SDK has Liquid Glass (macOS 26), when the selected one does
 * not: CI images keep newer Xcodes beside the default. Undefined keeps the
 * selected Xcode, and the box then draws the older translucent material.
 */
function developerDirWithGlass() {
  if (sdkVersion() >= 26) return undefined;
  let apps = [];
  try {
    apps = readdirSync("/Applications").filter((name) => /^Xcode.*\.app$/.test(name));
  } catch {
    return undefined;
  }
  const found = apps
    .map((name) => `/Applications/${name}/Contents/Developer`)
    .map((dir) => ({ dir, version: sdkVersion(dir) }))
    .filter(({ version }) => version >= 26)
    .sort((a, b) => b.version - a.version)[0];
  if (!found) console.warn("No macOS 26 SDK: the quick start box builds without Liquid Glass.");
  return found?.dir;
}

export function buildQuickStart() {
  if (process.platform !== "darwin") return;
  // CI builds each architecture in its own job and names it here.
  const arch = process.env.ROME_DESKTOP_NATIVE_ARCH ?? process.arch;
  const target = `${arch === "x64" ? "x86_64" : "arm64"}-apple-macos${MINIMUM_MACOS}`;
  mkdirSync(dirname(QUICK_START_BINARY), { recursive: true });
  const developerDir = developerDirWithGlass();
  const result = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-O",
      "-swift-version",
      "5",
      // QuickStartPanel.swift holds the entry point, as @main.
      "-parse-as-library",
      "-target",
      target,
      "-framework",
      "AppKit",
      "-framework",
      "ScreenCaptureKit",
      "-o",
      QUICK_START_BINARY,
      ...QUICK_START_SOURCES,
    ],
    {
      stdio: "inherit",
      env: { ...process.env, ...(developerDir ? { DEVELOPER_DIR: developerDir } : {}) },
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `The quick start helper did not compile${result.error ? ` (${result.error.message})` : ""}.`,
    );
  }
}
