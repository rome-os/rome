import { hostname } from "node:os";
import type { EnsureComputerUseHelper } from "./computer-use/host.js";
import type { HelperPermissionCache } from "./computer-use/launch.js";
import { createExecutor, type HostAudit } from "./executor.js";
import {
  runHostConnection,
  type HostConnectionOptions,
  type HostCredential,
  type HostEvent,
} from "./host-connection.js";

export type { HostCredential, HostEvent };

export interface HostOptions extends HostConnectionOptions {
  /** Every remote request is recorded here before it runs. An unavailable log refuses them. */
  audit: HostAudit;
  computerUseEnabled?: boolean;
  computerUseHelperPath?: string;
  computerUseLocale?: () => string | undefined;
  ensureComputerUseHelper?: EnsureComputerUseHelper;
  computerUseHelperAvailable?: () => boolean;
  strictBundledAppPath?: boolean;
  permissionCache?: HelperPermissionCache;
}

/** Runs until aborted or authorization ends. The caller owns interaction and credential storage. */
export function connectHost(options: HostOptions): Promise<void> {
  return runHostConnection(options, (session, send, sendFrame, secrets) =>
    createExecutor(
      session.name,
      options.audit,
      send,
      secrets,
      sendFrame,
      options.computerUseHelperPath,
      {
        executionEnabled: options.executionEnabled,
        remoteExecutionEnabled: options.remoteExecutionEnabled,
        computerUseEnabled: options.computerUseEnabled,
        ensureHelper: options.ensureComputerUseHelper,
        helperAvailable: options.computerUseHelperAvailable,
        computerUseLocale: options.computerUseLocale,
        strictBundledAppPath: options.strictBundledAppPath,
        permissionCache: options.permissionCache,
      },
    ),
  );
}

export const defaultDeviceName = () =>
  hostname()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .slice(0, 80) || "Computer";
