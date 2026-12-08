import { execFile as nodeExecFile } from "node:child_process";
import * as files from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { stagedHelperPath, userHome, withHelperLock } from "./shared-helper.js";

/** The launch agent's label. The helper app itself keeps its own bundle identifier. */
export const HELPER_LABEL = "com.rome.computer-use.helper";
const EXECUTABLE = "Contents/MacOS/RomeComputerUse";

export type RunTool = (
  tool: string,
  args: string[],
  options: { timeout: number; killSignal: "SIGKILL"; encoding: "utf8" },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsync = promisify(nodeExecFile);

/** The private folder of the one helper socket of this Mac user. */
export function helperRunDirectory(home = userHome()): string {
  return join(home, ".rome-computer-use", "run");
}

export function helperSocketPath(home = userHome()): string {
  return join(helperRunDirectory(home), "helper.sock");
}

export function launchAgentPath(home = userHome()): string {
  return join(home, "Library", "LaunchAgents", `${HELPER_LABEL}.plist`);
}

function escape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The agent starts only on `launchctl kickstart` and stays down once the helper exits, so it has
 * no RunAtLoad and no KeepAlive. The helper exits when no host and no window session remain.
 */
export function launchAgentPlist(appPath: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${HELPER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escape(join(appPath, EXECUTABLE))}</string>
    <string>--agent</string>
  </array>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
`;
}

export interface StartAgentOptions {
  homeDir?: string;
  uid?: number;
  execFile?: RunTool;
  fs?: Pick<typeof files, "mkdir" | "readFile" | "rename" | "writeFile">;
}

// Hosts in one process share one start of the agent.
const starting = new Map<string, Promise<"started" | "running">>();

/**
 * Registers the helper as a launch agent in this user's GUI domain and starts it on demand.
 *
 * The Rome app and `rome-node` write the same plist and load it with `launchctl`. The app does
 * not use `SMAppService`, which launches only programs inside the calling app's bundle, and the
 * helper runs from the staged copy both share. A helper that is already running keeps serving,
 * even from an older plist, so another host's sessions never end because this host started.
 */
export function startHelperAgent(options: StartAgentOptions): Promise<"started" | "running"> {
  if (process.env.NODE_ENV === "test" && (!options.execFile || !options.homeDir))
    return Promise.reject(new Error("Tests must supply a launchctl executor and temporary home"));
  const uid = options.uid ?? process.getuid!();
  const key = `${uid}:${options.homeDir ?? ""}`;
  const active = starting.get(key);
  if (active) return active;
  const home = options.homeDir ?? userHome();
  const parent = dirname(stagedHelperPath(home));
  const pending = files
    .mkdir(parent, { recursive: true, mode: 0o755 })
    .then(() => withHelperLock(parent, () => start(options, uid, home)))
    .finally(() => starting.delete(key));
  starting.set(key, pending);
  return pending;
}

async function start(
  { execFile = execFileAsync, fs = files }: StartAgentOptions,
  uid: number,
  homeDir: string,
): Promise<"started" | "running"> {
  const path = launchAgentPath(homeDir);
  const domain = `gui/${uid}`;
  const service = `${domain}/${HELPER_LABEL}`;
  const appPath = stagedHelperPath(homeDir);
  const plist = launchAgentPlist(appPath);
  const run = (args: string[]) =>
    execFile("/bin/launchctl", args, { timeout: 15_000, killSignal: "SIGKILL", encoding: "utf8" });
  const query = () =>
    run(["print", service]).then(
      ({ stdout }) => {
        const args = /^\s*arguments = \{\s*\n([^}]*?)^\s*\}/m
          .exec(stdout)?.[1]
          ?.trim()
          .split("\n")
          .map((line) => line.trim());
        const program = /^\s*program = (.+)$/m.exec(stdout)?.[1]?.trim() ?? args?.[0];
        const executable = join(appPath, EXECUTABLE);
        return {
          loaded: true,
          matches:
            program === executable &&
            (!args || (args.length === 2 && args[0] === executable && args[1] === "--agent")),
          running:
            !/^\s*state = (?:not running|exited)\s*$/m.test(stdout) ||
            /^\s*pid = \d+\s*$/m.test(stdout),
        };
      },
      (error: Error & { stderr?: string }) => {
        if (!/could not find service/i.test(error.stderr || error.message)) throw error;
        return { loaded: false, running: false, matches: false };
      },
    );

  let state = await query();
  const current = await fs.readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (current !== plist || (state.loaded && !state.matches)) {
    if (state.running) return "running";
    if (state.loaded) {
      // All Rome hosts hold the staging lock through kickstart. Recheck before removing the idle job.
      state = await query();
      if (state.running) return "running";
      if (state.loaded) await run(["bootout", service]);
      state.loaded = false;
    }
    if (current !== plist) {
      await fs.mkdir(dirname(path), { recursive: true, mode: 0o755 });
      const temporary = `${path}.${process.pid}.tmp`;
      await fs.writeFile(temporary, plist, { mode: 0o644 });
      await fs.rename(temporary, path);
    }
  }
  if (!state.loaded) {
    try {
      await run(["bootstrap", domain, path]);
    } catch (error) {
      // Another host can bootstrap the same agent first.
      state = await query();
      if (!state.loaded || !state.matches) throw error;
    }
  }
  if (state.running) return "running";
  await run(["kickstart", service]);
  return "started";
}
