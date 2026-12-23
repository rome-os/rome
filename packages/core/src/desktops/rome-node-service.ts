// Rome Node itself: whether it runs, and starting it. What it says about devices
// goes through devices/devices.ts.

import {
  CallerConfigurationError,
  createNodeClient,
  DaemonVersionError,
  nodeConfigFromEnvironment,
  readOptionalCallerCredential,
  startDaemon,
} from "@rome-os/node-core/client";
import type { DeviceServiceState, DeviceServiceStartError } from "@rome/api-types/devices";
import { withTracingSuppressed } from "../telemetry.js";

export interface RomeNodeService {
  /** Never starts Rome Node and never rejects. `unavailable` also while it has
   *  not been able to read the account's devices from Rome Cloud. */
  state(): Promise<DeviceServiceState>;
  /** Null once it runs, else why it does not. */
  start(): Promise<DeviceServiceStartError | null>;
}

/** Why Rome Node cannot be used, when its settings or its version say so. */
function setupError(error: unknown): "not_configured" | "incompatible" | undefined {
  if (error instanceof CallerConfigurationError && error.code === "not_configured")
    return "not_configured";
  return error instanceof DaemonVersionError ? "incompatible" : undefined;
}

export function createRomeNodeService(
  createClient: () => Pick<
    ReturnType<typeof createNodeClient>,
    "getDevicesStatus" | "disconnect"
  > = () => createNodeClient(nodeConfigFromEnvironment(process.env)),
  // Discovery is refused until the spawned daemon listens. A real failure rejects.
  startNode: () => Promise<unknown> = () =>
    withTracingSuppressed(() => startDaemon(nodeConfigFromEnvironment(process.env))),
  isLinked: () => Promise<boolean> = async () =>
    (await readOptionalCallerCredential(nodeConfigFromEnvironment(process.env))) !== null,
): RomeNodeService {
  return {
    async state() {
      // A client that met an incompatible Rome Node stays so, hence one for each read.
      let client: ReturnType<typeof createClient> | undefined;
      try {
        client = createClient();
        // Its connection state alone does not tell that Rome Cloud is out of reach.
        const status = await client.getDevicesStatus();
        if (status) return status.connection;
        // The client looks for a Rome Node before it looks at the settings.
        return (await isLinked()) ? "not_running" : "not_configured";
      } catch (error) {
        return setupError(error) ?? "unavailable";
      } finally {
        client?.disconnect();
      }
    },
    async start() {
      try {
        await startNode();
        return null;
      } catch (error) {
        return setupError(error) ?? "start_failed";
      }
    },
  };
}
