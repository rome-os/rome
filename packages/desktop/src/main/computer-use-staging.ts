import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type EnsureComputerUseHelper,
  hasStagedHelperDirectory,
  type PublishBundle,
  stageComputerUseHelper as stageSharedHelper,
  type StagingOptions as SharedStagingOptions,
} from "@rome-os/node-core/host";

const executable = "Contents/MacOS/RomeComputerUse";
const AT_FDCWD = -2;
const RENAME_SWAP = 2;
const RENAME_EXCL = 4;

export type { PublishBundle };
export interface StagingOptions extends SharedStagingOptions {
  onReadyChange?: () => void;
}

let darwinRenameatx:
  | ((fromFd: number, from: string, toFd: number, to: string, flags: number) => number)
  | undefined;

// Atomic bundle publish via Darwin renameatx_np so the staged path is never missing during updates.
function darwinPublish(source: string, destination: string, replace: boolean): void {
  const koffi = require("koffi") as typeof import("koffi");
  darwinRenameatx ??= koffi
    .load(null)
    .func("int renameatx_np(int, const char *, int, const char *, unsigned int)");
  const primary = replace ? RENAME_SWAP : RENAME_EXCL;
  if (darwinRenameatx(AT_FDCWD, source, AT_FDCWD, destination, primary) === 0) return;
  let errno = koffi.errno();
  const fallback =
    !replace && errno === koffi.os.errno.EEXIST
      ? RENAME_SWAP
      : replace && errno === koffi.os.errno.ENOENT
        ? RENAME_EXCL
        : undefined;
  if (fallback !== undefined) {
    if (darwinRenameatx(AT_FDCWD, source, AT_FDCWD, destination, fallback) === 0) return;
    errno = koffi.errno();
  }
  throw new Error(`renameatx_np failed (errno ${errno})`);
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

export function stageComputerUseHelper(options: StagingOptions): Promise<boolean> {
  return stageSharedHelper({ ...options, publish: options.publish ?? darwinPublish });
}
