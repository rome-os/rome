import {
  createNodeClient,
  nodeConfigFromEnvironment,
  CallerConfigurationError,
  DaemonVersionError,
  DeviceActionError,
  startDaemon,
} from "@rome-os/node-core/client";
import {
  deviceFilesResponseSchema,
  deviceFolderCreatedSchema,
  devicesStatusSchema,
  type DeviceFolderCreateErrorCode,
  type DeviceList,
  type DeviceFilesErrorCode,
  type DeviceFilesResponse,
  type DeviceManageErrorCode,
  type DevicesStatus,
} from "@rome/api-types/devices";
import { createLogger } from "../logger.js";
import { withTracingSuppressed } from "../telemetry.js";

export type DeviceManageResult = { ok: true } | { ok: false; code: DeviceManageErrorCode };

const manageErrors = new Set<string>(["device_not_found", "invalid_device_name"]);

export type DeviceFilesResult =
  | { ok: true; folder: DeviceFilesResponse }
  | { ok: false; code: DeviceFilesErrorCode };

/** A device action's answer, or the device's or the gateway's error code. */
export type DeviceRunResult =
  | { ok: true; result: unknown }
  | { ok: false; code: string; message: string; details?: Record<string, unknown> };

export type DeviceFolderCreateResult =
  | { ok: true; path: string }
  | { ok: false; code: DeviceFolderCreateErrorCode };

const pathErrors = new Set<string>(["not_found", "not_a_directory", "permission_denied"]);
const createErrors = new Set<string>(["already_exists", "invalid_name"]);

/** Maps an fs.list failure to what the folder picker can tell the guardian. */
function filesErrorCode(code: string): DeviceFilesErrorCode {
  if (code === "unsupported_action") return "upgrade_required";
  if (code === "target_unavailable") return "offline";
  return pathErrors.has(code) ? (code as DeviceFilesErrorCode) : "unavailable";
}

export function createNodeDevicesService(
  createClient: () => Pick<
    ReturnType<typeof createNodeClient>,
    "getDevicesStatus" | "listDevices" | "run" | "renameDevice" | "removeDevice" | "disconnect"
  > = () => createNodeClient(nodeConfigFromEnvironment(process.env)),
  // Discovery is refused until the spawned daemon listens. A real failure rejects.
  start: () => Promise<unknown> = () =>
    withTracingSuppressed(() => startDaemon(nodeConfigFromEnvironment(process.env))),
) {
  let client: ReturnType<typeof createClient> | undefined;
  async function manage(
    request: (client: ReturnType<typeof createClient>) => Promise<void>,
  ): Promise<DeviceManageResult> {
    try {
      client ??= createClient();
      await request(client);
      return { ok: true };
    } catch (error) {
      if (error instanceof DeviceActionError && manageErrors.has(error.code))
        return { ok: false, code: error.code as DeviceManageErrorCode };
      if (error instanceof DaemonVersionError) {
        client?.disconnect();
        client = undefined;
      }
      return { ok: false, code: "unavailable" };
    }
  }
  return {
    async start(): Promise<void> {
      await start();
    },
    async getStatus(): Promise<DevicesStatus> {
      try {
        client ??= createClient();
        const status = await client.getDevicesStatus();
        return status === null
          ? { connection: "not_running", checkedAt: new Date().toISOString(), devices: [] }
          : devicesStatusSchema.parse(status);
      } catch (error) {
        if (error instanceof DaemonVersionError) {
          client?.disconnect();
          client = undefined;
        }
        return {
          connection:
            error instanceof CallerConfigurationError && error.code === "not_configured"
              ? "not_configured"
              : error instanceof DaemonVersionError
                ? "incompatible"
                : "unavailable",
          checkedAt: new Date().toISOString(),
          devices: [],
        };
      }
    },
    /**
     * Authorized devices from Cloud's list. Unlike getStatus it sends
     * no probe to any device. Null when the caller cannot reach the list.
     */
    async listDevices(): Promise<DeviceList | null> {
      try {
        client ??= createClient();
        const list = await client.listDevices();
        return {
          devices: list.items.map((item) => ({
            id: item.id,
            name: typeof item.device_name === "string" ? item.device_name : item.id,
            platform: typeof item.platform === "string" ? item.platform : null,
          })),
        };
      } catch (error) {
        if (error instanceof DaemonVersionError) {
          client?.disconnect();
          client = undefined;
        }
        return null;
      }
    },
    /** Lists one folder on a device through its read-only `fs.list` action. */
    async listFiles(deviceId: string, path?: string): Promise<DeviceFilesResult> {
      try {
        client ??= createClient();
        const response = await client.run(deviceId, "fs.list", path ? { path } : {});
        if (!response.ok) return { ok: false, code: filesErrorCode(response.error.code) };
        const folder = deviceFilesResponseSchema.safeParse(response.result);
        return folder.success
          ? { ok: true, folder: folder.data }
          : { ok: false, code: "unavailable" };
      } catch (error) {
        if (error instanceof DaemonVersionError) {
          client?.disconnect();
          client = undefined;
        }
        return { ok: false, code: "unavailable" };
      }
    },
    /**
     * Creates one folder in `parent` through the device's `fs.mkdir` action.
     * A device from before that action answers `upgrade_required`.
     */
    async createFolder(
      deviceId: string,
      parent: string,
      name: string,
    ): Promise<DeviceFolderCreateResult> {
      try {
        client ??= createClient();
        const response = await client.run(deviceId, "fs.mkdir", { parent, name });
        if (!response.ok) {
          const code = response.error.code;
          return {
            ok: false,
            code: createErrors.has(code)
              ? (code as DeviceFolderCreateErrorCode)
              : code === "invalid_args"
                ? "invalid_name"
                : filesErrorCode(code),
          };
        }
        const created = deviceFolderCreatedSchema.safeParse(response.result);
        return created.success
          ? { ok: true, path: created.data.path }
          : { ok: false, code: "unavailable" };
      } catch (error) {
        if (error instanceof DaemonVersionError) {
          client?.disconnect();
          client = undefined;
        }
        return { ok: false, code: "unavailable" };
      }
    },
    /**
     * Runs one action on a device and passes its answer on as the device gave
     * it. A device that is offline answers `target_unavailable` at once: no
     * queue, no wake.
     */
    async runAction(deviceId: string, action: string, args: unknown): Promise<DeviceRunResult> {
      try {
        client ??= createClient();
        const response = await client.run(deviceId, action, args);
        return response.ok
          ? { ok: true, result: response.result }
          : {
              ok: false,
              code: response.error.code,
              message: response.error.message,
              ...(response.error.details ? { details: response.error.details } : {}),
            };
      } catch (error) {
        if (error instanceof DaemonVersionError) {
          client?.disconnect();
          client = undefined;
        }
        return {
          ok: false,
          code: "gateway_unavailable",
          message: "Rome could not reach its device connection service.",
        };
      }
    },
    /** Renames a device in the account through Cloud. */
    renameDevice(deviceId: string, name: string): Promise<DeviceManageResult> {
      return manage((c) => c.renameDevice(deviceId, name));
    },
    /** Removes a device from the account through Cloud. */
    removeDevice(deviceId: string): Promise<DeviceManageResult> {
      return manage((c) => c.removeDevice(deviceId));
    },
    close: () => {
      client?.disconnect();
      client = undefined;
    },
  };
}

/** Releases the stopped chat's windows wherever the instance can reach a Mac. */
export async function endComputerSessionsForChat(
  devices: Pick<ReturnType<typeof createNodeDevicesService>, "listDevices" | "runAction">,
  chat: string,
): Promise<void> {
  const log = createLogger("node-devices");
  // A delayed discovery should not start releasing windows in a later turn.
  const deadline = AbortSignal.timeout(3000);
  const listed = await devices.listDevices().catch(() => null);
  if (!listed || deadline.aborted) {
    log.warn("could not list devices for a stopped chat turn");
    return;
  }
  const macs = new Set(
    listed.devices.filter(({ platform }) => platform === "macos").map(({ id }) => id),
  );
  await Promise.all(
    [...macs].map(async (id) => {
      const response = await devices.runAction(id, "computer.end_chat", { chat }).catch(() => null);
      if (!response?.ok)
        log.debug("device could not end a chat's window sessions", {
          code: response?.code ?? "gateway_unavailable",
        });
    }),
  );
}
