// A Rome Node to test against: the real one, run in this process, with a Rome
// Cloud and a gateway of its own, where a test signs devices in and says what
// they answer. To run a whole Rome on it, start Rome with `env`.

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNodeClient, createNodeConfig } from "@rome-os/node-core/client";
import { serveDaemon } from "@rome-os/node-core/daemon";
import { writePrivateJson } from "@rome-os/node-core/storage";
import { type WebSocket, WebSocketServer } from "ws";

export interface TestDevice {
  readonly id: string;
  name: string;
  platform: string;
  /** Whether its app is in front, so that the gateway can pass calls to it. */
  online: boolean;
  /** It gets what is sent to it and never answers. */
  silent?: boolean;
  /** Each call that reached it, in order. Checks of who is online are not calls. */
  readonly received: { tool: string; args: unknown }[];
  /** What it does with a call: a value is the tool's result. */
  answer: (tool: string, args: unknown) => unknown;
  /** What it says of itself when Rome checks who is online. */
  info: Record<string, unknown>;
  /** When Rome Cloud says it last used its sign-in. */
  lastUsedAt?: string;
}

/** An error code the device answers with. */
export class DeviceError {
  constructor(
    readonly code: string,
    readonly message: string,
    readonly kind?: string,
  ) {}
}

/** The device got the call, and the line is cut before its answer. */
export const CUT_LINE = Symbol("cut line");

export interface TestRomeNode {
  readonly createClient: () => ReturnType<typeof createNodeClient>;
  /** The settings that lead a Rome to this Rome Node. */
  readonly env: { ROME_NODE_CONFIG_DIR: string; ROME_NODE_DAEMON_PORT: string };
  /** What Rome Cloud lists. */
  readonly devices: Map<string, TestDevice>;
  signIn(device?: Partial<TestDevice>): TestDevice;
  /** `down`: Rome Cloud answers no request for the list or a change to it.
   *  `lose answers`: it makes the change, and its answer is lost.
   *  `signed out`: it refuses this Rome's sign-in. */
  cloud: "up" | "down" | "lose answers" | "signed out";
  close(): Promise<void>;
}

const listen = async (server: ReturnType<typeof createServer>): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

const jsonOf = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
};

export async function startRomeNode(): Promise<TestRomeNode> {
  const devices = new Map<string, TestDevice>();
  const answer = (response: ServerResponse, status: number, body: unknown) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

  const cloudServer = createServer(async (request, response) => {
    if (request.url === "/v1/gateway/config")
      return answer(response, 200, { gatewayUrl: `ws://127.0.0.1:${cloudPort}/gateway` });
    if (node.cloud === "down") return answer(response, 503, {});
    if (node.cloud === "signed out")
      return answer(response, 401, { error: "invalid_device_session" });
    if (request.method === "GET")
      return answer(response, 200, {
        items: [...devices.values()].map((device) => ({
          id: device.id,
          device_name: device.name,
          platform: device.platform,
          ...(device.lastUsedAt ? { last_used_at: device.lastUsedAt } : {}),
        })),
      });
    const device = devices.get(request.url?.split("/").pop() ?? "");
    if (!device) return answer(response, 404, { error: "device_not_found" });
    if (request.method === "DELETE") devices.delete(device.id);
    else {
      const { name } = await jsonOf(request);
      if (typeof name !== "string" || !name.trim() || name.length > 80)
        return answer(response, 400, { error: "invalid_device_name" });
      device.name = name.trim();
    }
    if (node.cloud === "lose answers") return request.socket.destroy();
    answer(response, 200, {});
  });
  const cloudPort = await listen(cloudServer);

  const gateway = new WebSocketServer({ server: cloudServer });
  gateway.on("connection", (socket: WebSocket) =>
    socket.on("message", async (data) => {
      const { id, to, payload } = JSON.parse(String(data));
      const send = (message: object) => socket.send(JSON.stringify({ id, ...message }));
      const device = devices.get(to);
      if (!device?.online) return send({ type: "error", code: "target_unavailable" });
      if (payload.action !== "system.info")
        device.received.push({ tool: payload.action, args: payload.args });
      if (device.silent) return;
      const result =
        payload.action === "system.info"
          ? device.info
          : await device.answer(payload.action, payload.args);
      if (result === CUT_LINE) return socket.terminate();
      send({
        from: to,
        payload:
          result instanceof DeviceError
            ? { type: "response", ok: false, error: { ...result } }
            : { type: "response", ok: true, result },
      });
    }),
  );

  const directory = await mkdtemp(join(tmpdir(), "rome-test-node-"));
  const portFinder = createServer();
  const port = await listen(portFinder);
  await new Promise<void>((resolve) => portFinder.close(() => resolve()));
  const config = createNodeConfig({ directory, port });
  await writePrivateJson(join(directory, "caller.json"), {
    version: 1,
    cloudUrl: `http://127.0.0.1:${cloudPort}`,
    token: `romedev_${"a".repeat(43)}`,
  });
  const stop = new AbortController();
  const served = serveDaemon(config, stop.signal);
  const createClient = () => createNodeClient(config);
  // A client that finds no Rome Node would start one of its own.
  const probe = createClient();
  while (!(await probe.getConnectionStatus()))
    await Promise.race([new Promise((resolve) => setTimeout(resolve, 10)), served]);
  probe.disconnect();

  const node: TestRomeNode = {
    createClient,
    env: { ROME_NODE_CONFIG_DIR: directory, ROME_NODE_DAEMON_PORT: String(port) },
    devices,
    signIn: (given = {}) => {
      const device: TestDevice = {
        id: randomUUID(),
        name: "My iPhone",
        platform: "ios",
        online: true,
        received: [],
        answer: () => ({}),
        info: {},
        ...given,
      };
      devices.set(device.id, device);
      return device;
    },
    cloud: "up",
    close: async () => {
      stop.abort();
      await served;
      for (const socket of gateway.clients) socket.terminate();
      cloudServer.closeAllConnections();
      await new Promise<void>((resolve) => cloudServer.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
  return node;
}
