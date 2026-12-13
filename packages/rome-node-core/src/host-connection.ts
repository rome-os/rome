import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "./actions.js";
import { cloudOrigin, cloudRequest, CloudError, gatewayConfig } from "./cloud.js";
import { connectGateway } from "./client.js";
import { createNodeSocket } from "./socket.js";
import type { DeviceSession } from "./login.js";
import type { CredentialStore } from "./storage.js";
import { createLimitedResponder, REMOTE_EXECUTION_OFF } from "./limited.js";
import type { Frame } from "./frame.js";
import type { HostAudit } from "./executor.js";
import {
  validId,
  type GatewayBadge,
  type GatewayNotification,
  type InboundEnvelope,
  type OutboundEnvelope,
} from "./protocol.js";

// The part of a device host that does not depend on what the computer lets run: the sign-in,
// the Gateway connection and its status. What answers requests is passed in. This file must not
// import the executor (a type import is fine), so a host that runs nothing links no exec code.

export type HostCredential = DeviceSession & { name: string };
export type HostEvent =
  | { type: "authorization_required" }
  | { type: "retrying" }
  | { type: "device"; name: string; deviceId: string }
  | { type: "connection"; status: import("./client.js").ConnectionStatus };

export interface HostConnectionOptions {
  cloudUrl: string;
  name: string;
  signal: AbortSignal;
  credentials: CredentialStore<HostCredential>;
  authorize(cloudUrl: string, name: string, signal: AbortSignal): Promise<DeviceSession>;
  onEvent?(event: HostEvent): void;
  /** Read before dispatching each envelope or frame. False routes it to the limited responder. */
  executionEnabled?(): boolean;
  /** When set, commands and files have their own switch on this host. */
  remoteExecutionEnabled?: boolean;
  /**
   * Rome Cloud asked this computer to show a notification. Without a handler, as in the
   * `rome-node` CLI, it is dropped.
   */
  onNotification?(notification: GatewayNotification): void;
  /** The app icon count Rome Cloud sent with a notification, or alone. Without a handler it is dropped. */
  onBadge?(badge: GatewayBadge): void;
  /** Connection changes are recorded here. */
  audit?: Pick<HostAudit, "host">;
}

/** What answers the requests that arrive over the connection. */
export interface HostResponder {
  receive(message: InboundEnvelope): Promise<void> | void;
  receiveFrame(frame: Frame): Promise<void> | void;
  /** The connection is gone: stop work for it. */
  disconnect(): void;
  /** Resolves once work that started has ended, so a stop can wait for it. */
  idle(): Promise<void>;
}

/**
 * Runs until aborted or authorization ends. The caller owns interaction and credential storage.
 * `responder` gets the requests of one connection, and may use `send` and `sendFrame` to reply.
 */
export async function runHostConnection(
  options: HostConnectionOptions,
  responder: (
    session: HostCredential,
    send: (message: OutboundEnvelope) => boolean,
    sendFrame: (frame: Frame) => boolean,
    secrets: string[],
  ) => HostResponder,
): Promise<void> {
  const { name, signal, credentials } = options;
  if (signal.aborted) return;
  const cloudUrl = cloudOrigin(options.cloudUrl);
  const stored = await credentials.load();
  let session: (DeviceSession & { name: string }) | null =
    isRecord(stored) &&
    stored.cloudUrl === cloudUrl &&
    typeof stored.token === "string" &&
    /^(?:romedev|romemob)_[A-Za-z0-9_-]{43}$/.test(stored.token) &&
    validId(stored.deviceId) &&
    typeof stored.name === "string"
      ? { cloudUrl, token: stored.token, deviceId: stored.deviceId, name: stored.name }
      : null;
  let gatewayUrl = "";
  let attempt = 0;
  while (!signal.aborted) {
    if (!session) {
      options.onEvent?.({ type: "authorization_required" });
      session = { ...(await options.authorize(cloudUrl, name, signal)), name };
      await credentials.save(session);
    }
    try {
      gatewayUrl = await gatewayConfig(cloudUrl, session.token);
      break;
    } catch (error) {
      if (error instanceof CloudError && error.code === "invalid_device_session") {
        await credentials.clear();
        session = null;
        continue;
      }
      options.onEvent?.({ type: "retrying" });
      await delay(Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6)), undefined, {
        signal,
      }).catch(() => {});
    }
  }
  if (signal.aborted || !session) return;
  const devices = await cloudRequest(cloudUrl, "/api/account/devices", session.token).catch(
    () => null,
  );
  if (isRecord(devices) && Array.isArray(devices.items)) {
    const device = devices.items.find(
      (item: unknown) => isRecord(item) && item.id === session?.deviceId,
    );
    if (isRecord(device) && typeof device.device_name === "string") {
      session.name = device.device_name;
      await credentials.save(session);
    }
  }
  if (signal.aborted) return;
  const active = session;
  options.onEvent?.({ type: "device", name: active.name, deviceId: active.deviceId });
  await new Promise<void>((resolve, reject) => {
    const send = (message: OutboundEnvelope): boolean => connection.send(message);
    const sendFrame = (frame: Frame): boolean => connection.sendFrame(frame);
    const executor = responder(active, send, sendFrame, [active.token]);
    const limited = createLimitedResponder(
      active.name,
      send,
      sendFrame,
      options.remoteExecutionEnabled === undefined ? undefined : REMOTE_EXECUTION_OFF,
    );
    const currentResponder = () => (options.executionEnabled?.() === false ? limited : executor);
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener("abort", abort);
      executor.disconnect();
      connection.stop();
      // Requests the disconnect cut off write their end records before the host stops.
      void Promise.race([executor.idle(), delay(3000, undefined, { ref: false })]).then(() =>
        error ? reject(error) : resolve(),
      );
    };
    const abort = () => finish();
    const connection = connectGateway({
      gatewayUrl,
      getToken: () => active.token,
      createSocket: createNodeSocket,
      beforeConnect: async () => {
        try {
          return await gatewayConfig(cloudUrl, active.token);
        } catch (error) {
          if (error instanceof CloudError && error.code === "invalid_device_session") return null;
          throw error;
        }
      },
      onMessage: (message) => {
        if ("from" in message) void currentResponder().receive(message);
      },
      onFrame: (frame) => void currentResponder().receiveFrame(frame),
      onNotification: options.onNotification,
      onBadge: options.onBadge,
      onStatus: (status) => {
        if (status !== "online" && status !== "connecting") executor.disconnect();
        options.audit?.host(
          {
            event: "connection",
            status,
            deviceId: active.deviceId,
            name: active.name,
            cloudOrigin: cloudUrl,
          },
          [active.token],
        );
        options.onEvent?.({ type: "connection", status });
        if (status === "revoked" || status === "superseded") {
          queueMicrotask(() =>
            finish(
              new Error(
                status === "revoked"
                  ? "This device was removed from your account. Connect it again to add it back."
                  : "Another connection replaced this device. This process has stopped.",
              ),
            ),
          );
        }
      },
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
