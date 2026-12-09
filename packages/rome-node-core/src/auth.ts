import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "./actions.js";
import { CloudError, cloudOrigin, cloudRequest, gatewayConfig } from "./cloud.js";
import { daemonStatus } from "./daemon-client.js";
import {
  callerCredentialPath,
  readOptionalCallerCredential,
  CallerConfigurationError,
  type NodeConfig,
} from "./local.js";
import { writePrivateJson } from "./storage.js";

const communicationToken = /^romedev_[A-Za-z0-9_-]{43}$/;

class ServerAuthError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export async function configureCaller(
  origin: string,
  token: string,
  config: NodeConfig,
): Promise<void> {
  await saveCaller(origin, token, config, false);
}

async function saveCaller(
  origin: string,
  token: string,
  config: NodeConfig,
  instance: boolean,
): Promise<void> {
  if (!communicationToken.test(token)) throw new Error("Invalid communication token.");
  if (await daemonStatus(config))
    throw new CallerConfigurationError(
      "daemon_running",
      "Stop the caller daemon before changing credentials.",
    );
  await gatewayConfig(origin, token);
  await writePrivateJson(callerCredentialPath(config), {
    cloudUrl: origin,
    token,
    ...(instance && { instance }),
  });
}

/**
 * Points the caller at the signer, so it holds no secret and needs no `gateway-credential`
 * call. Does nothing when the file already names this Cloud and socket. Throws, and leaves the
 * file as it was, when `signerSocket` is not an absolute path, which the caller could not read.
 */
export async function configureSignerCaller(
  origin: string,
  signerSocket: string,
  config: NodeConfig,
): Promise<void> {
  if (!isAbsolute(signerSocket)) throw new Error("ROME_SIGNER_SOCKET must be an absolute path.");
  const cloudUrl = cloudOrigin(origin);
  const existing = await readOptionalCallerCredential(config);
  if (existing?.cloudUrl === cloudUrl && existing.signerSocket === signerSocket) return;
  if (await daemonStatus(config))
    throw new CallerConfigurationError(
      "daemon_running",
      "Stop the caller daemon before changing credentials.",
    );
  await writePrivateJson(callerCredentialPath(config), {
    version: 2,
    instance: true,
    cloudUrl,
    signerSocket,
  });
}

async function exchangeInstanceToken(origin: string, token: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(new URL("/api/instance/gateway-credential", origin), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ServerAuthError("Could not reach Rome Cloud to authorize this server.", true);
  }
  if (!response.ok)
    throw new ServerAuthError(
      `Rome Cloud rejected server authorization (HTTP ${response.status}).`,
      response.status === 429 || response.status >= 500,
    );
  const body: unknown = await response.json().catch(() => null);
  if (
    !isRecord(body) ||
    typeof body.deviceToken !== "string" ||
    !communicationToken.test(body.deviceToken)
  )
    throw new ServerAuthError("Rome Cloud returned an invalid communication credential.");
  return body.deviceToken;
}

function requireInstanceToken(token: string | undefined): string {
  const trimmed = token?.trim();
  if (!trimmed || !/^romeinst_[A-Za-z0-9_-]+$/.test(trimmed))
    throw new CallerConfigurationError(
      "instance_token_required",
      "Server authorization requires an Instance Token.",
    );
  return trimmed;
}

/** An unmarked caller gets one upgrade check. A failure reports a warning and keeps the credential usable. */
export async function authorizeServer(
  origin: string,
  instanceToken: string | undefined,
  config: NodeConfig,
  onRetry?: () => void,
  onUpgradeFailure: (error: Error) => void = (error) => {
    console.warn("Could not upgrade the saved caller credential.", error.message);
  },
): Promise<void> {
  const cloudUrl = cloudOrigin(origin);
  const existing = await readOptionalCallerCredential(config);
  if (existing) {
    if (existing.cloudUrl !== cloudUrl)
      throw new Error(
        "Caller credentials belong to another Cloud origin. Configure auth manually.",
      );
    if (existing.instance) return;
    try {
      if (existing.token) {
        // Legacy files do not say who provisioned them. Check that both credentials belong to this instance's owner.
        const identity = await cloudRequest(
          cloudUrl,
          "/api/instance/whoami",
          requireInstanceToken(instanceToken),
        );
        const catalog = await cloudRequest(cloudUrl, "/v1/instances", existing.token);
        if (
          !isRecord(identity) ||
          typeof identity.instanceId !== "string" ||
          !identity.instanceId ||
          !isRecord(catalog) ||
          !Array.isArray(catalog.items) ||
          !catalog.items.some(
            (item) =>
              isRecord(item) &&
              item.id === identity.instanceId &&
              (item.role === "owner" || item.role === undefined),
          )
        )
          throw new Error("The saved caller credential does not belong to this instance's owner.");
        await writePrivateJson(callerCredentialPath(config), { ...existing, instance: true });
      }
    } catch (error) {
      onUpgradeFailure(error instanceof Error ? error : new Error(String(error)));
    }
    return;
  }

  const token = requireInstanceToken(instanceToken);
  if (await daemonStatus(config))
    throw new CallerConfigurationError(
      "daemon_running",
      "Stop the caller daemon before configuring credentials.",
    );

  let deviceToken: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await delay(attempt === 1 ? 1000 : 5000);
    try {
      // Reuse a minted token when validation fails transiently. Another POST
      // would leave an additional permanent credential at Cloud.
      deviceToken ??= await exchangeInstanceToken(cloudUrl, token);
      await saveCaller(cloudUrl, deviceToken, config, true);
      return;
    } catch (error) {
      const retryable =
        (error instanceof ServerAuthError && error.retryable) ||
        (error instanceof CloudError && error.code === "cloud_unavailable");
      if (!retryable || attempt === 2) throw error;
      onRetry?.();
    }
  }
}
