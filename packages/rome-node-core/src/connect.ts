import { isRecord } from "./actions.js";
import { cloudOrigin, cloudRequest } from "./cloud.js";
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
        blockedPages: async () => {
          try {
            const catalog = await cloudRequest(session.cloudUrl, "/v1/instances", session.token);
            if (!isRecord(catalog) || !Array.isArray(catalog.items)) return ["--block-browsers"];
            const origins = new Set<string>();
            if (session.cloudUrl.startsWith("https:")) origins.add(session.cloudUrl);
            for (const item of catalog.items) {
              if (!isRecord(item) || typeof item.origin !== "string") return ["--block-browsers"];
              origins.add(cloudOrigin(item.origin));
            }
            const pages = [...origins];
            return Buffer.byteLength(JSON.stringify(pages)) <= 8192 ? pages : ["--block-browsers"];
          } catch {
            return ["--block-browsers"];
          }
        },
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
