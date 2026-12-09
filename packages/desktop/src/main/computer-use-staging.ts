import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type EnsureComputerUseHelper,
  hasStagedHelperDirectory,
  stageComputerUseHelper,
  type StagingOptions as SharedStagingOptions,
} from "@rome-os/node-core/host";

const executable = "Contents/MacOS/RomeComputerUse";
interface StagingOptions extends SharedStagingOptions {
  onReadyChange?: () => void;
}

export function createStagedComputerUseHelper(options: StagingOptions & { stagedPath: string }) {
  let state: "pending" | "ready" | "failed" = "pending";
  const hasTemplate = () =>
    existsSync(join(options.templatePath, executable)) &&
    existsSync(join(options.templatePath, "Contents/Info.plist"));
  const helperReady = () =>
    state === "ready" &&
    hasStagedHelperDirectory(options.stagedPath) &&
    existsSync(join(options.stagedPath, executable)) &&
    existsSync(join(options.stagedPath, "Contents/Info.plist"));
  const helperAvailable = () => (state === "pending" ? hasTemplate() : helperReady());
  const ensureHelper: EnsureComputerUseHelper = async (callOptions) => {
    const wasAvailable = helperAvailable();
    if (!callOptions?.force && helperReady()) return true;
    // A copied executable can appear before its permissions and registration are ready.
    if (state === "ready") state = "failed";
    const next = await stageComputerUseHelper(options);
    state = next ? "ready" : "failed";
    if (helperAvailable() !== wasAvailable) options.onReadyChange?.();
    return next;
  };
  return { ensureHelper, helperReady, helperAvailable };
}
