/**
 * Compiles the quick start box, a native macOS helper, to native/rome-quick-start.
 * The packaged app carries it in Resources/native/ (see electron-builder.yml)
 * and src/main/quick-start starts it. Off macOS, or without the Swift
 * compiler, nothing is built and the app runs without quick start.
 */
import { spawnSync } from "child_process";
import { mkdirSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const QUICK_START_SOURCE = resolve(root, "swift/QuickStartPanel.swift");
export const QUICK_START_BINARY = resolve(root, "native/rome-quick-start");

/** The macOS the app supports (electron-builder.yml `minimumSystemVersion`). */
const MINIMUM_MACOS = "13.0";

export function buildQuickStart() {
  if (process.platform !== "darwin") return;
  // CI builds each architecture in its own job and names it here.
  const arch = process.env.ROME_DESKTOP_NATIVE_ARCH ?? process.arch;
  const target = `${arch === "x64" ? "x86_64" : "arm64"}-apple-macos${MINIMUM_MACOS}`;
  mkdirSync(dirname(QUICK_START_BINARY), { recursive: true });
  const result = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-O",
      "-target",
      target,
      "-framework",
      "AppKit",
      "-o",
      QUICK_START_BINARY,
      QUICK_START_SOURCE,
    ],
    { stdio: "inherit" },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `The quick start helper did not compile${result.error ? ` (${result.error.message})` : ""}.`,
    );
  }
}
