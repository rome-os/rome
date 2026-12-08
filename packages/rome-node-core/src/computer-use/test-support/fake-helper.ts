// A TypeScript stand-in for the macOS Computer Use helper, for tests. It speaks helper wire
// protocol 2 (`native/fixtures/wire-protocol.json`) over a real Unix socket and models the parts
// of the helper that decide access: admission, Allow any caller, the macOS
// permissions, the one lease slot, stop marks, the idle limit and the 4-hour cap.
// ../fake-helper.test.ts checks it against the wire fixture that the Swift self-test also reads.

import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";

type Json = Record<string, unknown>;
type Missing = "accessibility" | "screen_recording";
type Via = "rome_app" | "any_caller";

export const FAKE_HELPER_LIMITS = {
  idleMs: 1_800_000,
  capMs: 14_400_000,
  allowAnyCallerAskIntervalMs: 600_000,
} as const;

export interface FakeWindow {
  window: number;
  appName: string;
  bundleName: string;
  bundleId: string;
  title: string;
  bounds: [number, number, number, number];
}

export interface FakeHelperOptions {
  socketPath: string;
  now?: () => number;
  /** Stop marks to issue in order, before random ones. The first is the start mark. */
  marks?: string[];
  /** Binding ids to issue in order, before random ones. */
  bindings?: string[];
  windows?: FakeWindow[];
  /** Whether a caller that says it is the Rome app passes the signature check. */
  romeAppSigned?: boolean;
  /**
   * Answers the Allow any caller question: true confirms, false cancels, and undefined leaves it
   * unanswered until it times out, which is not a decline. Without it, the person cancels.
   */
  authenticate?: (peer: string) => boolean | undefined;
  helperBuild?: number;
}

interface Lease {
  connection: FakeConnection;
  chat: string;
  lastActive: number;
  bindings: Map<string, FakeWindow>;
}

const ONE_PIXEL_PNG = (() => {
  const png = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(png);
  png.writeUInt32BE(1, 16);
  png.writeUInt32BE(1, 20);
  return png;
})();

function frame(message: Json, binary: Buffer = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(json.byteLength, 0);
  header.writeUInt32BE(binary.byteLength, 4);
  return Buffer.concat([header, json, binary]);
}

function reply(id: unknown, result: Json): Json {
  return { v: 2, id, ok: true, result };
}

function failure(id: unknown, code: string, extra: Json = {}): Json {
  return { v: 2, id, ok: false, error: { code, ...extra } };
}

class FakeConnection {
  via?: Via;
  private helloSeen = false;
  private buffer = Buffer.alloc(0);
  /** Lease ends this connection has not been told about by a failed call yet, by chat. */
  readonly ended = new Map<string, string>();
  /** Lease attempts that already opened the permission guide, by chat and message. */
  readonly guided = new Set<string>();

  private readonly helper: FakeHelper;
  readonly socket: Socket;

  constructor(helper: FakeHelper, socket: Socket) {
    this.helper = helper;
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => {});
    socket.on("close", () => helper.disconnected(this));
  }

  send(message: Json, binary?: Buffer) {
    if (!this.socket.destroyed) this.socket.write(frame(message, binary));
  }

  private receive(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.byteLength >= 8) {
      const length = this.buffer.readUInt32BE(0);
      const binary = this.buffer.readUInt32BE(4);
      if (this.buffer.byteLength < 8 + length + binary) return;
      let message: unknown;
      try {
        message = JSON.parse(this.buffer.subarray(8, 8 + length).toString());
      } catch {}
      this.buffer = this.buffer.subarray(8 + length + binary);
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        this.send(failure(null, "invalid_frame"));
        this.socket.end();
        return;
      }
      this.handle(message as Json);
    }
  }

  private handle(request: Json) {
    const { id } = request;
    if (request.v !== 2) {
      const update = typeof request.v === "number" && request.v > 2 ? "helper" : "caller";
      this.send(failure(id ?? null, "upgrade_required", { helperProtocol: 2, update }));
      this.socket.end();
      return;
    }
    const method = String(request.method);
    const params = (request.params ?? {}) as Json;
    if (method === "hello") return this.send(this.hello(id, params));
    if (!this.via) {
      if (method === "allow_any_caller")
        return this.send(this.helper.allowAnyCaller(this, id, params));
      return this.send(failure(id, "not_admitted"));
    }
    switch (method) {
      case "state":
        return this.send(reply(id, this.helper.state()));
      case "allow_any_caller":
        return this.send(this.helper.allowAnyCaller(this, id, params));
      case "open_permission_guide": {
        const missing = this.helper.missing();
        if (missing.length) this.helper.guidesOpened++;
        return this.send(reply(id, { opened: missing.length > 0, missing }));
      }
      case "windows":
      case "bind":
      case "unbind":
      case "observe":
      case "act":
      case "release": {
        const [message, binary] = this.helper.window(this, id, method, params);
        return this.send(message, binary);
      }
      default:
        return this.send(failure(id, "method_unavailable"));
    }
  }

  private hello(id: unknown, params: Json): Json {
    if (params.protocol !== 2)
      return failure(id, "upgrade_required", {
        helperProtocol: 2,
        update: typeof params.protocol === "number" && params.protocol > 2 ? "helper" : "caller",
      });
    const caller = params.caller as { kind?: string } | undefined;
    const first = !this.helloSeen;
    this.helloSeen = true;
    if (!this.via) {
      if (caller?.kind === "rome_app" && this.helper.romeAppSigned) this.via = "rome_app";
      else if (this.helper.settings.allowAnyCaller) this.via = "any_caller";
      else if (
        first &&
        params.ask !== false &&
        !this.helper.settings.declined &&
        this.helper.helloMayAsk() &&
        this.helper.ask(String(caller?.kind))
      )
        this.via = "any_caller";
    }
    if (!this.via) return failure(id, "not_admitted");
    return reply(id, {
      protocol: 2,
      helperVersion: "1.0.0",
      helperBuild: this.helper.helperBuild,
      admitted: true,
      via: this.via,
      stopMark: this.helper.stopMark,
    });
  }
}

/** One Mac user's helper. Tests drive the person's side through its methods. */
export class FakeHelper {
  readonly settings = { allowAnyCaller: false, declined: false };
  readonly permissions = { accessibility: true, screenRecording: true };
  readonly blocked = new Set<string>();
  readonly connections = new Set<FakeConnection>();
  /** Every input sent to an app. */
  readonly dispatches: Json[] = [];
  /** How many times the helper asked the person about Allow any caller. */
  asks = 0;
  guidesOpened = 0;
  lease?: Lease;
  readonly romeAppSigned: boolean;
  readonly helperBuild: number;
  private readonly server: Server;
  private readonly now: () => number;
  private readonly marks: string[];
  private readonly bindingIds: string[];
  private readonly windows: FakeWindow[];
  private readonly issued: string[] = [];
  private readonly caps = new Map<string, { message: string; capStart: number }>();
  private lastAsk = -Infinity;

  private readonly options: FakeHelperOptions;

  constructor(options: FakeHelperOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.marks = [...(options.marks ?? [])];
    this.bindingIds = [...(options.bindings ?? [])];
    this.windows = options.windows ?? [
      {
        window: 101,
        appName: "Notes",
        bundleName: "Notes",
        bundleId: "com.apple.Notes",
        title: "Groceries",
        bounds: [0, 25, 800, 600],
      },
    ];
    this.romeAppSigned = options.romeAppSigned ?? true;
    this.helperBuild = options.helperBuild ?? 1;
    this.issue();
    this.server = createServer((socket) => {
      this.connections.add(new FakeConnection(this, socket));
    });
  }

  get stopMark(): string {
    return this.issued.at(-1)!;
  }

  async start(): Promise<void> {
    mkdirSync(dirname(this.options.socketPath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(this.options.socketPath), 0o700);
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.socketPath, resolve);
    });
    // A process that hosts the fake still exits once its own work is done.
    this.server.unref();
    chmodSync(this.options.socketPath, 0o600);
  }

  async close(): Promise<void> {
    for (const connection of this.connections) connection.socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** The person presses Stop in the menu bar. */
  stop(): void {
    this.endLease("stopped");
    this.issue();
  }

  /** The person turns a macOS permission off, or back on. */
  setPermission(name: "accessibility" | "screenRecording", granted: boolean): void {
    this.permissions[name] = granted;
    if (!granted) this.endLease("permission_lost");
  }

  /** The Mac goes to sleep. */
  sleep(): void {
    this.endLease("sleep");
  }

  revokeAnyCaller(): void {
    this.settings.allowAnyCaller = false;
    for (const connection of this.connections) {
      if (connection.via !== "any_caller") continue;
      if (this.lease?.connection === connection) this.endLease("not_admitted");
      connection.via = undefined;
    }
  }

  /** Ends a lease that ran past the idle limit or the cap. Tests call it after moving the clock. */
  tick(): void {
    const lease = this.lease;
    if (!lease) return;
    const cap = this.caps.get(lease.chat);
    if (
      this.now() - lease.lastActive >= FAKE_HELPER_LIMITS.idleMs ||
      (cap && this.now() - cap.capStart >= FAKE_HELPER_LIMITS.capMs)
    )
      this.endLease("session_expired");
  }

  missing(): Missing[] {
    const missing: Missing[] = [];
    if (!this.permissions.accessibility) missing.push("accessibility");
    if (!this.permissions.screenRecording) missing.push("screen_recording");
    return missing;
  }

  state(): Json {
    return {
      allowAnyCaller: this.settings.allowAnyCaller,
      permissions: { ...this.permissions },
      lease: this.lease ? "active" : "idle",
      stopMark: this.stopMark,
    };
  }

  /** Whether a hello may ask now, under the helper-wide limit that explicit requests share. Asking starts the interval. */
  helloMayAsk(): boolean {
    if (this.now() - this.lastAsk < FAKE_HELPER_LIMITS.allowAnyCallerAskIntervalMs) return false;
    this.lastAsk = this.now();
    return true;
  }

  ask(_peer: string): boolean {
    this.asks++;
    const answer = this.options.authenticate ? this.options.authenticate(_peer) : false;
    if (answer === undefined) return false;
    if (answer) {
      this.settings.allowAnyCaller = true;
      this.settings.declined = false;
    } else this.settings.declined = true;
    return answer;
  }

  allowAnyCaller(connection: FakeConnection, id: unknown, params: Json): Json {
    if (params.on !== true) {
      this.revokeAnyCaller();
      return connection.via ? reply(id, this.state()) : reply(id, { allowAnyCaller: false });
    }
    if (connection.via !== "rome_app") {
      const wait = this.lastAsk + FAKE_HELPER_LIMITS.allowAnyCallerAskIntervalMs - this.now();
      if (!connection.via && wait > 0) return failure(id, "rate_limited", { retryAfterMs: wait });
      if (!connection.via) this.lastAsk = this.now();
    }
    if (!this.ask("explicit")) return failure(id, "not_admitted");
    connection.via ??= "any_caller";
    return reply(id, this.state());
  }

  disconnected(connection: FakeConnection): void {
    this.connections.delete(connection);
    if (this.lease?.connection === connection) this.endLease("disconnected");
  }

  window(connection: FakeConnection, id: unknown, method: string, params: Json): [Json, Buffer?] {
    const lease = params.lease as { chat: string; message: string; mark: string; turn: string };
    // A stale mark comes first, even for release and unbind, and replaces the notice of an ended lease.
    if (lease.mark !== this.stopMark) {
      connection.ended.delete(lease.chat);
      return [failure(id, this.issued.includes(lease.mark) ? "stopped" : "restarted")];
    }
    if (method === "release") {
      const holds = this.lease?.connection === connection && this.lease.chat === lease.chat;
      if (holds) this.endLease("released");
      return [reply(id, { released: holds })];
    }
    const holds = this.lease?.connection === connection && this.lease.chat === lease.chat;
    if (method === "unbind") {
      const binding = String(params.binding);
      if (!holds || !this.lease!.bindings.delete(binding))
        return [failure(id, "binding_not_found")];
      return [reply(id, { binding, released: true })];
    }
    const ended = connection.ended.get(lease.chat);
    if (ended) {
      connection.ended.delete(lease.chat);
      return [failure(id, "lease_ended", { reason: ended })];
    }
    const missing = this.missing();
    if (missing.length) {
      const attempt = JSON.stringify([lease.chat, lease.message]);
      const starts = !holds && !this.lease;
      const guideOpened = starts && !connection.guided.has(attempt);
      if (guideOpened) {
        connection.guided.add(attempt);
        this.guidesOpened++;
      }
      return [failure(id, "needs_system_permission", { missing, guideOpened })];
    }
    const target =
      method === "bind"
        ? this.windows.find((window) => window.window === params.window)
        : method === "windows"
          ? undefined
          : this.lease?.bindings.get(String(params.binding));
    if (target && this.blocked.has(target.bundleId)) return [failure(id, "blocked_app")];
    if (!holds) {
      const cap = this.caps.get(lease.chat);
      if (cap?.message === lease.message && this.now() - cap.capStart >= FAKE_HELPER_LIMITS.capMs)
        return [failure(id, "capped")];
      if (this.lease) return [failure(id, "busy")];
      if (cap?.message !== lease.message)
        this.caps.set(lease.chat, { message: lease.message, capStart: this.now() });
      this.lease = { connection, chat: lease.chat, lastActive: this.now(), bindings: new Map() };
      connection.guided.clear();
    }
    const active = this.lease!;
    switch (method) {
      case "windows":
        return [
          reply(id, {
            windows: this.windows.filter(
              (window) =>
                !this.blocked.has(window.bundleId) &&
                (params.application === undefined || window.appName === params.application),
            ),
          }),
        ];
      case "bind": {
        if (!target) return [failure(id, "window_unavailable")];
        const binding = this.bindingIds.shift() ?? randomUUID();
        active.bindings.set(binding, target);
        return [reply(id, { binding, window: target })];
      }
      case "observe": {
        if (!target) return [failure(id, "binding_not_found")];
        active.lastActive = this.now();
        const tree = { ref: "e1", role: "AXWindow", actions: [], children: [] };
        const result: Json = { binding: params.binding, tree, truncated: false, refTTLms: 60_000 };
        if (params.screenshot !== true) return [reply(id, result)];
        result.screenshot = { mimeType: "image/png", width: 1, height: 1, bytes: 33 };
        return [reply(id, result), ONE_PIXEL_PNG];
      }
      default: {
        if (!target) return [failure(id, "binding_not_found")];
        active.lastActive = this.now();
        const { lease: _lease, ...input } = params;
        this.dispatches.push(input);
        return [reply(id, { binding: params.binding, dispatched: true })];
      }
    }
  }

  private issue(): void {
    this.issued.push(this.marks.shift() ?? randomBytes(16).toString("base64url"));
    for (const connection of this.connections)
      connection.send({ v: 2, event: "stop_mark", mark: this.stopMark });
  }

  private endLease(reason: string): void {
    const lease = this.lease;
    if (!lease) return;
    this.lease = undefined;
    if (reason === "released" || reason === "disconnected") return;
    lease.connection.ended.set(lease.chat, reason);
    lease.connection.send({ v: 2, event: "lease_ended", chat: lease.chat, reason });
  }
}
