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
import { connectHost } from "@rome-os/node-core/host";
import { writePrivateJson } from "@rome-os/node-core/storage";
import {
  decodeMeta,
  encodeFrame,
  encodeMeta,
  FRAME_TYPE,
  type Frame,
  parseFrame,
} from "@rome-os/node-core";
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

/** An answer that comes with bytes, to a call sent as a binary frame. */
export class WithBytes {
  constructor(
    readonly result: unknown,
    readonly bytes: Uint8Array,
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
  /** Signs in this machine as a computer, with the real program that computers
   *  run: calls to it run here. Resolves once it is connected. */
  signInThisMachine(): Promise<TestDevice>;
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

  /** Who connects with which token, but for Rome itself. */
  const tokens = new Map<string, string>();
  const ROME_ID = randomUUID();
  const gateway = new WebSocketServer({ server: cloudServer });
  // The connections of Rome and of the real computers, by id.
  const sockets = new Map<string, WebSocket>();
  /** Has a device of the test's answer a call. Undefined: it gives none. */
  const answerOf = async (
    device: TestDevice,
    { action, args }: { action: string; args: unknown },
    socket: WebSocket,
  ) => {
    if (action !== "system.info") device.received.push({ tool: action, args });
    if (device.silent) return;
    const answered = action === "system.info" ? device.info : await device.answer(action, args);
    if (answered === CUT_LINE) return void socket.terminate();
    if (answered instanceof DeviceError)
      return { payload: { type: "response", ok: false, error: { ...answered } } };
    const { result, bytes } =
      answered instanceof WithBytes ? answered : { result: answered, bytes: undefined };
    return { payload: { type: "response", ok: true, result }, bytes };
  };
  const passFrame = async (from: string, socket: WebSocket, frame: Frame) => {
    const back = (type: Frame["type"], meta: unknown, body: Uint8Array = new Uint8Array()) =>
      socket.send(
        encodeFrame({ type, id: frame.id, peer: frame.peer, meta: encodeMeta(meta), body }),
      );
    const target = sockets.get(frame.peer);
    if (target) return target.send(encodeFrame({ ...frame, peer: from }));
    const device = devices.get(frame.peer);
    if (!device?.online) return back(FRAME_TYPE.routeError, { code: "target_unavailable" });
    const request = decodeMeta(frame.meta) as { action: string; args: unknown };
    const answered = await answerOf(device, request, socket);
    if (answered) back(FRAME_TYPE.response, answered.payload, answered.bytes);
  };
  gateway.on("connection", (socket: WebSocket, request: IncomingMessage) => {
    const from = tokens.get(request.headers.authorization ?? "") ?? ROME_ID;
    sockets.set(from, socket);
    socket.on("close", () => {
      if (sockets.get(from) === socket) sockets.delete(from);
    });
    socket.on("message", async (data, isBinary) => {
      if (isBinary) {
        const frame = parseFrame(data as Buffer);
        return frame ? passFrame(from, socket, frame) : undefined;
      }
      const { id, to, payload } = JSON.parse(String(data));
      const send = (message: object) => socket.send(JSON.stringify({ id, ...message }));
      const target = sockets.get(to);
      if (target) return target.send(JSON.stringify({ id, from, payload }));
      const device = devices.get(to);
      if (!device?.online) return send({ type: "error", code: "target_unavailable" });
      const answered = await answerOf(device, payload, socket);
      if (answered) send({ from: to, payload: answered.payload });
    });
  });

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

  const computers = new AbortController();
  const connected: Promise<void>[] = [];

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
    signInThisMachine: async () => {
      const device = node.signIn({ name: "This machine", platform: process.platform });
      const token = `romedev_${randomUUID().replaceAll("-", "").padEnd(43, "0")}`;
      tokens.set(`Bearer ${token}`, device.id);
      const cloudUrl = `http://127.0.0.1:${cloudPort}`;
      const credential = { cloudUrl, token, deviceId: device.id, name: device.name };
      await new Promise<void>((resolve) => {
        const host = connectHost({
          cloudUrl,
          name: device.name,
          signal: computers.signal,
          credentials: {
            load: async () => credential,
            save: async () => {},
            clear: async () => {},
          },
          authorize: async () => credential,
          audit: {
            hint: "",
            start: async () => 1,
            end: () => {},
            host: () => {},
            status: async () => ({ state: "ok" }),
          },
          onEvent: (event) => {
            if (event.type === "connection" && event.status === "online") resolve();
          },
        });
        connected.push(host);
      });
      return device;
    },
    cloud: "up",
    close: async () => {
      stop.abort();
      computers.abort();
      await Promise.all([served, ...connected]);
      for (const socket of gateway.clients) socket.terminate();
      cloudServer.closeAllConnections();
      await new Promise<void>((resolve) => cloudServer.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
  return node;
}
