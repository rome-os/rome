import { execFile as nodeExecFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { installLaunchAgent } from "./launch-agent.js";
import { HELPER_EXECUTABLE, stagedHelperPath } from "./paths.js";
import { type RunTool, stageHelper, type StagingOptions } from "./staging.js";

const execFileAsync = promisify(nodeExecFile);

export type HelperSetupOptions = StagingOptions & {
  installAgent?: typeof installLaunchAgent;
};

/** Stages the helper, keeps its launch agent running, and repeats only after a failure or `force`. */
export interface HelperSetup {
  ensure(options?: { force?: boolean }): Promise<boolean>;
  /** Whether a helper is bundled or staged, without staging it. */
  available(): boolean;
}

export function createHelperSetup(options: HelperSetupOptions): HelperSetup {
  const execFile: RunTool = options.execFile ?? execFileAsync;
  let ready = false;
  let running: Promise<boolean> | undefined;
  const exists = (app: string) => existsSync(join(app, HELPER_EXECUTABLE));

  async function setUp(): Promise<boolean> {
    try {
      const staged = await stageHelper(options);
      const installed = await (options.installAgent ?? installLaunchAgent)({
        homeDir: options.homeDir,
        restart: staged.replaced,
        execFile,
      });
      if (staged.replaced || installed) await migrateOldGrants(staged.path);
      return true;
    } catch (error) {
      options.log.error(`Computer Use helper unavailable: ${error}`);
      return false;
    }
  }

  /**
   * Removes the macOS permissions of the helper's old bundle identifier, which helper builds
   * that admit any program still carry. The new helper does it, since it knows that identifier.
   */
  async function migrateOldGrants(app: string) {
    await execFile(join(app, HELPER_EXECUTABLE), ["--migrate-old-grants"], {
      timeout: 15_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    }).catch((error) => {
      options.log.warn(`Could not remove the old Computer Use helper's permissions: ${error}`);
    });
  }

  return {
    ensure({ force = false } = {}) {
      if (ready && !force) return Promise.resolve(true);
      running ??= setUp()
        .then((result) => {
          ready = result;
          return result;
        })
        .finally(() => {
          running = undefined;
        });
      return running;
    },
    available: () =>
      (options.platform ?? process.platform) === "darwin" &&
      ((options.templatePath !== undefined && exists(options.templatePath)) ||
        exists(stagedHelperPath(options.homeDir))),
  };
}
