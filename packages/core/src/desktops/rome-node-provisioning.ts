import { authorizeServer, configureSignerCaller } from "@rome-os/node-core/auth";
import {
  nodeConfigFromEnvironment,
  readOptionalCallerCredential,
  startDaemon,
} from "@rome-os/node-core/client";
import { createLogger } from "../logger.js";
import { withTracingSuppressed } from "../telemetry.js";
import { cloudBearer, isInstanceLinked, signerSocketPath } from "../instance/instance-identity.js";
import { getRomeCloudOrigin } from "../instance/rome-cloud-origin.js";

const log = createLogger("rome-node-provisioning");

/** Never rejects. Call at boot and after enrollment without awaiting on the login path. */
export function createNodeCallerProvisioner(): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (pending) return pending;
    // Deferring setup also catches synchronous configuration failures without blocking startup.
    pending = Promise.resolve()
      .then(async () => {
        const origin = getRomeCloudOrigin();
        const config = nodeConfigFromEnvironment(process.env);
        const signerSocket = signerSocketPath();
        if (signerSocket) {
          // Until Rome Cloud knows the signer key, the caller could not connect with it.
          if (!origin || !isInstanceLinked()) return;
          await configureSignerCaller(origin, signerSocket, config);
          log.info("Node caller authorization ready");
        } else {
          const token = await cloudBearer();
          if (token && origin) {
            await authorizeServer(origin, token, config, undefined, (error) => {
              log.warn("Could not upgrade the saved caller credential", { error: error.message });
            });
            log.info("Node caller authorization ready");
          } else if (!(await readOptionalCallerCredential(config))) {
            return;
          }
        }
        try {
          // Discovery is refused until the spawned daemon listens. A real
          // failure rejects and is logged below.
          await withTracingSuppressed(() => startDaemon(config));
          log.info("Node caller daemon started");
        } catch (error) {
          log.warn("Node caller daemon failed to start", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
      .catch(() => {
        log.warn("Node caller setup failed. Check rome-node auth status.");
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
