import { homedir } from "node:os";
import { join } from "node:path";

export const APP_NAME = "Rome Computer Use.app";
export const HELPER_EXECUTABLE = "Contents/MacOS/RomeComputerUse";
export const HELPER_LABEL = "com.rome.computer-use.helper";
const TEAM = "4YWXB26F39";

/**
 * The signature every helper this program stages or talks to must satisfy. The generation comes
 * from the helper's signed Info.plist, so raising it retires older helper builds.
 */
export const HELPER_REQUIREMENT = `identifier "${HELPER_LABEL}" and anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and info[RomeHelperGeneration] = "1"`;

/** The folder that holds the one staged helper of this Mac user and its socket. */
export function helperHome(home = homedir()): string {
  return join(home, ".rome-computer-use");
}

export function stagedHelperPath(home = homedir()): string {
  return join(helperHome(home), APP_NAME);
}

export function helperSocketPath(home = homedir()): string {
  return join(helperHome(home), "run", "helper.sock");
}

export function launchAgentPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${HELPER_LABEL}.plist`);
}
