import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SettingsAccess } from "./app-shims/store";
import { COMPUTER_USE_REQUESTED_KEY } from "./computer-use-settings";
import { createLogger } from "./logger";

const log = createLogger("computer-use-legacy");
const run = promisify(execFile);

const LEGACY_BUNDLE_ID = "com.rome.computer-use";
const LEGACY_LABEL = "com.rome.computer-use.helper";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

type Run = (file: string, args: string[]) => Promise<unknown>;

/**
 * Removes the separate Computer Use helper that earlier versions copied to
 * ~/.rome-computer-use and started as a launch agent, now that the helper runs inside the app.
 * A person who had set it up keeps the choice, and the app asks again for the grants, which
 * macOS kept for the old helper's identity. Every step is best effort.
 */
export async function removeLegacyComputerUse({
  home = homedir(),
  settings,
  uid = process.getuid?.() ?? 0,
  runTool = (file, args) => run(file, args, { timeout: 10_000 }),
}: {
  home?: string;
  settings: SettingsAccess;
  uid?: number;
  runTool?: Run;
}): Promise<void> {
  const directory = join(home, ".rome-computer-use");
  const plist = join(home, "Library", "LaunchAgents", `${LEGACY_LABEL}.plist`);
  if (!existsSync(directory) && !existsSync(plist)) return;
  try {
    const optIn = JSON.parse(readFileSync(join(directory, "opt-in.json"), "utf8")) as unknown;
    if (optIn && typeof optIn === "object" && "optedIn" in optIn && optIn.optedIn === true) {
      settings.write(COMPUTER_USE_REQUESTED_KEY, "true");
    }
  } catch {
    // No choice was recorded.
  }
  const attempt = async (file: string, args: string[]) => {
    try {
      await runTool(file, args);
    } catch {
      // A step that has nothing to undo fails, which leaves the rest to do.
    }
  };
  await attempt("/bin/launchctl", ["bootout", `gui/${uid}/${LEGACY_LABEL}`]);
  rmSync(plist, { force: true });
  // tccutil finds the old grants by bundle id only while LaunchServices still knows the bundle.
  await attempt("/usr/bin/tccutil", ["reset", "All", LEGACY_BUNDLE_ID]);
  const app = join(directory, "Rome Computer Use.app");
  if (existsSync(app)) await attempt(LSREGISTER, ["-u", app]);
  rmSync(directory, { recursive: true, force: true });
  log.info("Removed the earlier Computer Use helper");
}
