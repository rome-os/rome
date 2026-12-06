// A TypeScript stand-in for the macOS Computer Use helper. It speaks the wire
// protocol in packages/rome-node-core/native/README.md over the real Unix
// socket the host's bridge opens, and models the macOS permissions the helper
// reads. fake-helper.test.ts checks it against the protocol fixtures the Swift
// self-test also checks, so the fake and the helper cannot drift silently.

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

type Json = Record<string, unknown>;
type Missing = "accessibility" | "screen_recording";

export const FRAME_LIMITS = { metadata: 262_144, binary: 8_388_608 } as const;
const PERMISSION_DEADLINE_MS = 300_000;
const WINDOW = {
  window: 7,
  appName: "Finder",
  bundleName: "Finder",
  bundleId: "com.apple.finder",
  title: "Documents",
  bounds: [0, 0, 640, 480],
};

function proofMessage(fields: (string | number)[]): string {
  return ["rome-computer-use-v1", ...fields].join("\n");
}

function hostProof(secret: Buffer, hostPid: number, nonce: string): string {
  return createHmac("sha256", secret)
    .update(proofMessage(["host", hostPid, nonce]))
    .digest("base64");
}

export function verifyHostProof(
  secret: Buffer,
  hostPid: number,
  nonce: string,
  proof: unknown,
): boolean {
  if (typeof proof !== "string" || Buffer.from(nonce, "base64").byteLength !== 32) return false;
  const actual = Buffer.from(proof, "base64");
  const expected = Buffer.from(hostProof(secret, hostPid, nonce), "base64");
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

export function helperProof(
  secret: Buffer,
  hostPid: number,
  helperPid: number,
  nonce: string,
  instance: string,
): string {
  return createHmac("sha256", secret)
    .update(proofMessage(["helper", hostPid, helperPid, nonce, instance]))
    .digest("base64");
}

function encodeFrame(message: Json, binary: Buffer = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify(message));
  if (json.byteLength > FRAME_LIMITS.metadata || binary.byteLength > FRAME_LIMITS.binary)
    throw new Error("frame_limit");
  const header = Buffer.alloc(8);
  header.writeUInt32BE(json.byteLength, 0);
  header.writeUInt32BE(binary.byteLength, 4);
  return Buffer.concat([header, json, binary]);
}

export function reply(id: string | null, result: Json): Buffer {
  return encodeFrame({ v: 1, id, ok: true, result });
}

export function failure(id: string | null, code: string): Buffer {
  return encodeFrame({ v: 1, id, ok: false, error: { code } });
}

/** The helper's `status`, `stop` and `cancel` result. A stop drains while a window operation runs. */
export function stopState(stopped: boolean, draining = false): Json {
  if (!stopped) return { stop: "running" };
  return { stop: draining ? "cancel_requested" : "stop_confirmed", reason: "session_stopped" };
}

/** The `access_status` snapshot. A missing grant opens the permission guide at approval. */
export function accessSnapshot(missing: Missing[], revision: number, guideOpened = true): Json {
  return missing.length
    ? { status: "needs_system_permission", revision, missing, guideOpened }
    : { status: "authorized", revision };
}

/** How the user takes a grant away. The two reach the helper differently (#3083). */
export type Revocation = "switch_off" | "row_deleted";
type Grant = "granted" | Revocation;

/** One input the helper sent to an app, with the grant the TCC database held at that moment. */
export interface Dispatch {
  instance: string;
  scopeId?: string;
  granted: boolean;
  /** What the helper can say about the input's effect. It cannot read effects back yet. */
  effect: "unverifiable";
}

interface Prompt {
  connection: Connection;
  id: string;
  deadline: number;
}

class Connection {
  readonly instance = randomUUID().toUpperCase();
  readonly helperPid: number;
  scopeId?: string;
  private negotiated = false;
  private authorized = false;
  private stopped = false;
  private closed = false;
  private revision = 1;
  private missing: Missing[] = [];
  private guideOpened = false;
  private permissionDeadline = Number.POSITIVE_INFINITY;
  private waiter?: string;
  private bindings = new Set<string>();
  private pendingHello?: Json;
  // The in-process grant checks of a long-running helper. A new process reads
  // the TCC database. A running one sees a switch change and misses a deleted row.
  readonly cached: { accessibility: boolean; screenRecording: boolean };
  private buffer = Buffer.alloc(0);

  constructor(
    private readonly mac: FakeMac,
    private readonly socket: Socket,
    private readonly secret: Buffer,
    private readonly hostPid: number,
    readonly server: Server,
  ) {
    this.helperPid = mac.nextPid();
    this.cached = {
      accessibility: mac.tcc.accessibility === "granted",
      screenRecording: mac.tcc.screenRecording,
    };
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("error", () => {});
    socket.on("close", () => this.close());
  }

  get live() {
    return !this.closed;
  }

  get holdsControl() {
    return !this.closed && this.authorized && !this.stopped;
  }

  private send(frame: Buffer) {
    if (this.closed) return;
    this.mac.activity++;
    this.socket.write(frame);
  }

  private receive(chunk: Buffer) {
    this.mac.activity++;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.byteLength >= 8) {
      const length = this.buffer.readUInt32BE(0);
      if (this.buffer.byteLength < 8 + length) return;
      const message = JSON.parse(this.buffer.subarray(8, 8 + length).toString()) as Json;
      this.buffer = this.buffer.subarray(8 + length);
      this.handle(message);
    }
  }

  private identity(params: Json): Json | undefined {
    const nonce = typeof params.nonce === "string" ? params.nonce : "";
    if (!verifyHostProof(this.secret, this.hostPid, nonce, params.proof)) return;
    return {
      instance: this.instance,
      helperPid: this.helperPid,
      helperProof: helperProof(this.secret, this.hostPid, this.helperPid, nonce, this.instance),
    };
  }

  private handle(request: Json) {
    const id = String(request.id);
    const params = (request.params ?? {}) as Json;
    if (!this.authorized) {
      if (this.mac.prompts.some((prompt) => prompt.connection === this)) return;
      const identification = this.identity(params);
      if (!identification) return this.end(failure(id, "authentication_failed"));
      if (request.method === "scope_info" && !this.negotiated) {
        this.negotiated = true;
        return this.send(reply(id, { ...identification, scopedConsent: true }));
      }
      if (request.method !== "hello") return this.end(failure(id, "authentication_failed"));
      const scope = params.scope as { scopeId?: string } | undefined;
      if (this.negotiated && !scope) return this.end(failure(id, "invalid_request"));
      this.scopeId = scope?.scopeId;
      const timeout =
        typeof params.consentTimeoutMs === "number" ? params.consentTimeoutMs : 180_000;
      this.mac.prompts.push({ connection: this, id, deadline: this.mac.now() + timeout });
      this.pendingHello = identification;
      return;
    }
    switch (request.method) {
      case "access_status": {
        const after = params.afterRevision;
        if (typeof after === "number") {
          if (after < 1 || after > this.revision) return this.send(failure(id, "invalid_request"));
          if (after === this.revision) {
            if (this.waiter) return this.send(failure(id, "busy"));
            this.waiter = id;
            return;
          }
        }
        return this.send(reply(id, this.snapshot()));
      }
      case "open_permission_guide":
        // The guide reads the TCC database from a fresh process.
        this.refresh(this.mac.truth());
        if (this.missing.length && !this.guideOpened) {
          this.guideOpened = true;
          this.changed();
        }
        return this.send(reply(id, this.snapshot()));
      case "status":
        return this.send(reply(id, { instance: this.instance, ...stopState(this.stopped) }));
      case "cancel":
      case "stop":
        this.stopped = true;
        this.bindings.clear();
        return this.send(reply(id, stopState(true)));
      case "windows":
      case "bind":
      case "unbind":
      case "act":
        return this.send(this.window(id, String(request.method), params));
      default:
        return this.send(failure(id, "method_unavailable"));
    }
  }

  private window(id: string, method: string, params: Json): Buffer {
    if (this.stopped) return failure(id, "session_stopped");
    if (this.missing.length) {
      if (method !== "act" || !this.bindings.has(String(params.binding)))
        return failure(id, "needs_system_permission");
      return failure(id, `${this.missing[0]}_permission_required`);
    }
    switch (method) {
      case "windows":
        return reply(id, { windows: [WINDOW] });
      case "bind": {
        if (!this.cached.screenRecording) return this.permissionFailure(id, "screen_recording");
        const binding = randomUUID();
        this.bindings.add(binding);
        return reply(id, { binding, window: WINDOW });
      }
      case "unbind": {
        const binding = String(params.binding);
        if (!this.bindings.delete(binding)) return failure(id, "binding_not_found");
        return reply(id, { binding, released: true });
      }
      default: {
        const binding = String(params.binding);
        if (!this.bindings.has(binding)) return failure(id, "binding_not_found");
        if (!this.cached.accessibility) return this.permissionFailure(id, "accessibility");
        this.mac.dispatches.push({
          instance: this.instance,
          scopeId: this.scopeId,
          granted: this.mac.tcc.accessibility === "granted",
          effect: "unverifiable",
        });
        return reply(id, { binding, dispatched: true });
      }
    }
  }

  private permissionFailure(id: string, grant: Missing): Buffer {
    this.refresh({
      accessibility: grant === "accessibility" ? false : this.cached.accessibility,
      screenRecording: grant === "screen_recording" ? false : this.cached.screenRecording,
    });
    return failure(id, `${grant}_permission_required`);
  }

  private snapshot(): Json {
    return accessSnapshot(this.missing, this.revision, this.guideOpened);
  }

  private changed() {
    this.revision++;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      this.send(reply(waiter, this.snapshot()));
    }
  }

  /** Applies grant checks to the session, as the helper's watchdog does. */
  refresh(grants: { accessibility: boolean; screenRecording: boolean }) {
    this.cached.accessibility = grants.accessibility;
    this.cached.screenRecording = grants.screenRecording;
    if (!this.authorized || this.stopped || this.closed) return;
    const missing: Missing[] = [];
    if (!grants.accessibility) missing.push("accessibility");
    if (!grants.screenRecording) missing.push("screen_recording");
    if (missing.join() === this.missing.join()) return;
    if (!this.missing.length) {
      this.permissionDeadline = this.mac.now() + PERMISSION_DEADLINE_MS;
      this.bindings.clear();
    }
    if (!missing.length) this.permissionDeadline = Number.POSITIVE_INFINITY;
    this.missing = missing;
    this.changed();
  }

  answer(prompt: Prompt, decision: "approve" | "deny" | "expire") {
    if (decision === "deny") return this.end(failure(prompt.id, "consent_denied"));
    if (decision === "expire") return this.end(failure(prompt.id, "consent_expired"));
    this.authorized = true;
    if (!this.cached.accessibility) this.missing.push("accessibility");
    if (!this.cached.screenRecording) this.missing.push("screen_recording");
    if (this.missing.length) {
      this.guideOpened = true;
      this.permissionDeadline = this.mac.now() + PERMISSION_DEADLINE_MS;
    }
    this.send(
      reply(prompt.id, {
        ...this.pendingHello,
        auth: "session",
        locale: "en",
        access: this.snapshot(),
      }),
    );
  }

  tick(now: number) {
    if (this.holdsControl && this.missing.length && now >= this.permissionDeadline)
      this.end(failure(null, "permissions_expired"));
  }

  /** The user chose Stop Computer Use in the menu bar. */
  localStop() {
    if (this.closed) return;
    this.stopped = true;
    this.bindings.clear();
    this.send(failure(null, "cancel_requested"));
    this.end(failure(null, "session_stopped"));
  }

  end(frame?: Buffer) {
    if (frame) this.send(frame);
    this.close();
    this.socket.end();
  }

  private close() {
    if (this.closed) return;
    this.closed = true;
    this.mac.activity++;
    this.mac.prompts = this.mac.prompts.filter((prompt) => prompt.connection !== this);
  }
}

/** One Mac: its TCC database, the helper processes launched on it, and its consent prompts. */
export class FakeMac {
  tcc = { accessibility: "granted" as Grant, screenRecording: true };
  prompts: Prompt[] = [];
  readonly dispatches: Dispatch[] = [];
  readonly connections: Connection[] = [];
  /** Counts frames and socket events, so a harness can tell when the transport is quiet. */
  activity = 0;
  private readonly servers = new Set<Server>();
  private pid = 50_000;

  constructor(readonly now: () => number) {}

  nextPid() {
    return ++this.pid;
  }

  isAlive(pid: number) {
    return this.connections.some((connection) => connection.helperPid === pid && connection.live);
  }

  truth() {
    return {
      accessibility: this.tcc.accessibility === "granted",
      screenRecording: this.tcc.screenRecording,
    };
  }

  /** Implements the bridge's `launcher`: consume the bootstrap file and serve its socket. */
  readonly launcher = async ({ stateDir }: { stateDir: string }) => {
    const path = join(stateDir, "bootstrap.json");
    const bootstrap = JSON.parse(readFileSync(path, "utf8")) as { secret: string; hostPid: number };
    unlinkSync(path);
    // Closing a Unix socket server unlinks its path, which the bridge checks
    // after connecting, so the server stays open until the connection ends.
    const server = createServer((socket) => {
      if (this.connections.some((c) => c.server === server)) return void socket.destroy();
      socket.once("close", () => server.close());
      this.connections.push(
        new Connection(
          this,
          socket,
          Buffer.from(bootstrap.secret, "hex"),
          bootstrap.hostPid,
          server,
        ),
      );
    });
    this.servers.add(server);
    server.on("close", () => this.servers.delete(server));
    const socketPath = join(stateDir, "helper.sock");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    // The helper exposes its socket with mode 0600.
    chmodSync(socketPath, 0o600);
  };

  /** Answers the oldest open consent prompt. Returns false when none is open. */
  answer(decision: "approve" | "deny" | "expire"): boolean {
    const prompt = this.prompts.shift();
    if (!prompt) return false;
    prompt.connection.answer(prompt, decision);
    return true;
  }

  revokeAccessibility(how: Revocation) {
    this.tcc.accessibility = how;
    // macOS tells running processes about a switch change, not about a deleted row.
    if (how === "switch_off") this.broadcast();
  }

  grantAccessibility() {
    this.tcc.accessibility = "granted";
    this.broadcast();
  }

  setScreenRecording(granted: boolean) {
    this.tcc.screenRecording = granted;
    this.broadcast();
  }

  private broadcast() {
    for (const connection of this.connections) {
      connection.refresh({
        accessibility:
          this.tcc.accessibility === "switch_off"
            ? false
            : this.tcc.accessibility === "granted"
              ? true
              : connection.cached.accessibility,
        screenRecording: this.tcc.screenRecording,
      });
    }
  }

  localStop() {
    for (const connection of this.connections) connection.localStop();
  }

  /** Runs the helper's own deadlines: the consent dialog and the permission wait. */
  tick() {
    const now = this.now();
    for (const prompt of this.prompts.filter((prompt) => now >= prompt.deadline)) {
      this.prompts = this.prompts.filter((open) => open !== prompt);
      prompt.connection.answer(prompt, "expire");
    }
    for (const connection of this.connections) connection.tick(now);
  }

  /** Helper sessions that can still drive the Mac. */
  controllers() {
    return this.connections.filter((connection) => connection.holdsControl);
  }

  close() {
    for (const connection of this.connections) connection.end();
    for (const server of this.servers) server.close();
  }
}
