import * as files from "node:fs/promises";
import { dirname, join } from "node:path";
import { HELPER_EXECUTABLE, HELPER_LABEL, launchAgentPath, stagedHelperPath } from "./paths.js";
import type { RunTool } from "./staging.js";

export interface LaunchAgentOptions {
  homeDir?: string;
  /** Restart a running helper, because the staged copy was replaced by a higher build. */
  restart: boolean;
  execFile: RunTool;
  fs?: Pick<typeof files, "mkdir" | "readFile" | "rename" | "writeFile">;
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function launchAgentPlist(homeDir?: string): string {
  const executable = join(stagedHelperPath(homeDir), HELPER_EXECUTABLE);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${HELPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escape(executable)}</string>
    <string>--agent</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
`;
}

/**
 * Installs the per-user launch agent that keeps the staged helper running, and starts it.
 *
 * The Rome app and the command line write the same plist and load it with `launchctl`. The app
 * does not register it with `SMAppService`, because `SMAppService` launches only programs inside
 * the calling app's bundle, and the helper must run from the staged copy that both share.
 *
 * Returns whether the agent's plist changed, which means the helper was not running from it yet.
 */
export async function installLaunchAgent({
  homeDir,
  restart,
  execFile,
  fs = files,
}: LaunchAgentOptions): Promise<boolean> {
  const uid = process.getuid!();
  const path = launchAgentPath(homeDir);
  const domain = `gui/${uid}`;
  const service = `${domain}/${HELPER_LABEL}`;
  const plist = launchAgentPlist(homeDir);
  const run = (args: string[]) =>
    execFile("/bin/launchctl", args, { timeout: 15_000, killSignal: "SIGKILL", encoding: "utf8" });

  const current = await fs.readFile(path, "utf8").catch(() => undefined);
  const changed = current !== plist;
  if (changed) {
    await fs.mkdir(dirname(path), { recursive: true, mode: 0o755 });
    const temporary = `${path}.${process.pid}.tmp`;
    await fs.writeFile(temporary, plist, { mode: 0o644 });
    await fs.rename(temporary, path);
  }
  let loaded = await run(["print", service]).then(
    () => true,
    () => false,
  );
  if (loaded && changed) {
    await run(["bootout", service]).catch(() => {});
    loaded = false;
  }
  if (!loaded) await run(["bootstrap", domain, path]);
  else await run(restart ? ["kickstart", "-k", service] : ["kickstart", service]);
  return changed;
}
