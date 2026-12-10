/**
 * Compiles the Computer Use helper, a native macOS program, to native/rome-computer-use.
 * The packaged app carries it in Contents/MacOS (see electron-builder.yml), and
 * the app starts it as its own child, so macOS checks the app's Accessibility and
 * Screen Recording. Off macOS, on Intel, or without the Swift compiler, nothing is
 * built and the app runs without Computer Use.
 */
import { spawnSync } from "child_process";
import { mkdirSync, readdirSync, rmSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const COMPUTER_USE_SOURCES = resolve(root, "swift/computer-use");
export const COMPUTER_USE_BINARY = resolve(root, "native/rome-computer-use");

/** ScreenCaptureKit window capture needs macOS 14. The app turns Computer Use off before it. */
const MINIMUM_MACOS = "14.0";

/**
 * Compiles the helper. `selfTest` builds the test program instead, which runs
 * `--self-test` and serves without a desktop. Returns whether it built one.
 */
export function buildComputerUse({ output = COMPUTER_USE_BINARY, selfTest = false } = {}) {
  if (process.platform !== "darwin") return false;
  // CI builds each architecture in its own job and names it here.
  const arch = process.env.ROME_DESKTOP_NATIVE_ARCH ?? process.arch;
  if (arch !== "arm64") {
    // A copy left from an arm64 build must not ship in an Intel app.
    rmSync(output, { force: true });
    return false;
  }
  const sources = readdirSync(COMPUTER_USE_SOURCES)
    .filter((name) => name.endsWith(".swift"))
    .sort()
    .map((name) => join(COMPUTER_USE_SOURCES, name));
  mkdirSync(dirname(output), { recursive: true });
  const result = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-O",
      "-swift-version",
      "5",
      "-target",
      `arm64-apple-macosx${MINIMUM_MACOS}`,
      ...(selfTest ? ["-D", "SELF_TEST_BUILD"] : []),
      ...sources,
      "-o",
      output,
    ],
    { stdio: "inherit" },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `The Computer Use helper did not compile${result.error ? ` (${result.error.message})` : ""}.`,
    );
  }
  return true;
}
