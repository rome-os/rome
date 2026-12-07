// Checks the fake helper against the helper wire fixture (`native/fixtures/wire-protocol.json`),
// which the Swift helper's self-test reads too. Each fixture message is produced by putting the
// fake into the state that should yield it, and compared exactly, so a fixture edit that the fake
// does not follow is reported as a mismatch.

import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { helperRefusalOrder, leaseEndReasons } from "../contract.js";
import { encodeFrame, FrameDecoder } from "../frames.js";
import { FAKE_HELPER_LIMITS, FakeHelper, type FakeHelperOptions } from "./fake-helper.js";

type Json = Record<string, unknown>;

export interface WireFixture {
  protocol: number;
  lease: Record<string, string>;
  requests: { method: string; params?: unknown; message: Json }[];
  replies: { method: string; id: string; result: Json; message: Json }[];
  failures: { id: string | null; code: string; extra?: Json; message: Json }[];
  events: { message: Json }[];
  refusalOrder: string[];
  leaseEndReasons: string[];
  limits: Record<string, number>;
  versionMismatch: { request: Json; reply: Json }[];
}

const WAIT_MS = 2000;

/** A raw socket to the fake that keeps every message it receives, replies and events alike. */
class Wire {
  readonly received: Json[] = [];
  private closed = false;
  private readonly waiters = new Set<() => void>();

  private constructor(readonly socket: Socket) {
    const decoder = new FrameDecoder((message) => () => {
      this.received.push(message);
      this.wake();
    });
    socket.on("data", (chunk: Buffer) => decoder.push(chunk));
    socket.on("error", () => {});
    socket.on("close", () => {
      this.closed = true;
      this.wake();
    });
  }

  static async open(path: string): Promise<Wire> {
    const socket = createConnection(path);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return new Wire(socket);
  }

  private wake() {
    for (const waiter of [...this.waiters]) waiter();
  }

  /** The first message from index `from` on that matches, or undefined once none can arrive. */
  async next(match: (message: Json) => boolean, from = 0): Promise<Json | undefined> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const found = this.received.slice(from).find(match);
      if (found || this.closed || Date.now() >= deadline) return found;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, WAIT_MS);
        this.waiters.add(done);
      });
    }
  }

  send(message: Json): number {
    const from = this.received.length;
    this.socket.write(encodeFrame(message));
    return from;
  }

  async call(id: string, method: string, params?: unknown): Promise<Json | undefined> {
    const from = this.send({ v: 2, id, method, ...(params ? { params } : {}) });
    return this.next((message) => message.id === id, from);
  }

  close() {
    this.socket.destroy();
  }
}

/**
 * Runs the fake through the fixture and returns every difference, empty when the fake matches.
 * A fixture entry that no scenario here produces is reported too, so a new entry needs one.
 */
export async function fakeHelperMismatches(wire: WireFixture): Promise<string[]> {
  const mismatches: string[] = [];
  const compare = (what: string, actual: unknown, expected: unknown) => {
    if (!isDeepStrictEqual(actual, expected))
      mismatches.push(
        `${what}: got ${JSON.stringify(actual)}, fixture ${JSON.stringify(expected)}`,
      );
  };
  compare("protocol", 2, wire.protocol);
  compare("refusalOrder", [...helperRefusalOrder], wire.refusalOrder);
  compare("leaseEndReasons", [...leaseEndReasons], wire.leaseEndReasons);
  compare("limits", { ...FAKE_HELPER_LIMITS }, wire.limits);

  const { lease } = wire;
  // The marks are the fake's input: the helper draws them at random.
  const marks = [
    lease.mark,
    ...wire.events.flatMap(({ message }) =>
      message.event === "stop_mark" && typeof message.mark === "string" ? [message.mark] : [],
    ),
  ];
  const dir = mkdtempSync(join(tmpdir(), "rome-cu-wire-"));
  const socketPath = join(dir, "run", "helper.sock");
  let clock = 0;
  const produced = new Set<string>();
  const sections = wire as unknown as Record<string, { message?: Json; reply?: Json }[]>;
  const expect = (section: string, index: number, actual: unknown) => {
    if (index < 0) return;
    produced.add(`${section}[${index}]`);
    const entry = sections[section][index];
    compare(`${section}[${index}]`, actual, entry.message ?? entry.reply);
  };
  const failureAt = (id: string | null, code: string) =>
    wire.failures.findIndex((failure) => failure.id === id && failure.code === code);

  /** Runs one scenario on a fresh fake and closes both afterwards. */
  const scenario = async (
    options: Partial<FakeHelperOptions>,
    body: (helper: FakeHelper, caller: Wire) => Promise<void>,
  ) => {
    clock = 0;
    const helper = new FakeHelper({
      socketPath,
      now: () => clock,
      marks,
      helperBuild: 42,
      ...options,
    });
    await helper.start();
    const caller = await Wire.open(socketPath);
    try {
      await body(helper, caller);
    } finally {
      caller.close();
      await helper.close();
    }
  };
  const hello = (caller: Wire, kind: string) =>
    caller.call("h", "hello", { protocol: 2, caller: { kind, version: "0.2.0" } });

  try {
    // The requests in order, from a caller the person admits. r4 demotes it for the rest.
    await scenario({ authenticate: () => true }, async (helper, caller) => {
      helper.setPermission("screenRecording", false);
      const replies = new Map<unknown, Json | undefined>();
      for (const { message } of wire.requests) {
        const from = caller.send(message);
        replies.set(message.id, await caller.next((reply) => reply.id === message.id, from));
      }
      wire.replies.forEach((reply, index) => {
        if (reply.method !== "release") expect("replies", index, replies.get(reply.id));
      });
      expect("failures", failureAt("r5", "not_admitted"), replies.get("r5"));
    });

    // A window call while Screen Recording is off opens the guide for this lease attempt.
    await scenario({ authenticate: () => true }, async (helper, caller) => {
      helper.setPermission("screenRecording", false);
      await hello(caller, "cli");
      expect(
        "failures",
        failureAt("r5", "needs_system_permission"),
        await caller.call("r5", "windows", { lease, application: "Notes" }),
      );
    });

    // A lease idle past the limit ends, and the next call hears why.
    await scenario({ bindings: ["b1"] }, async (helper, caller) => {
      await hello(caller, "rome_app");
      await caller.call("b", "bind", { lease, window: 101 });
      clock += FAKE_HELPER_LIMITS.idleMs;
      helper.tick();
      expect(
        "failures",
        failureAt("r6", "lease_ended"),
        await caller.call("r6", "act", { lease, binding: "b1", action: "click", x: 40, y: 20 }),
      );
    });

    // A hello that must not ask refuses a caller nobody admitted, without a question.
    await scenario({ authenticate: () => true }, async (helper, caller) => {
      const passive = wire.requests.find((request) => request.message.id === "r3")?.message;
      const from = passive ? caller.send(passive) : 0;
      expect(
        "failures",
        failureAt("r3", "not_admitted"),
        await caller.next((reply) => reply.id === "r3", from),
      );
      compare("asks after a hello that must not ask", helper.asks, 0);
    });

    // A caller nobody admitted asks twice in a row, and the second ask is limited.
    await scenario({}, async (_helper, caller) => {
      await caller.call("first", "allow_any_caller", { on: true });
      expect(
        "failures",
        failureAt("r4", "rate_limited"),
        await caller.call("r4", "allow_any_caller", { on: true }),
      );
    });

    // A frame whose JSON does not parse.
    await scenario({}, async (_helper, caller) => {
      const json = Buffer.from("{not json");
      const header = Buffer.alloc(8);
      header.writeUInt32BE(json.byteLength, 0);
      caller.socket.write(Buffer.concat([header, json]));
      expect("failures", failureAt(null, "invalid_frame"), await caller.next((m) => "ok" in m));
    });

    // A lease is released, taken again, and stopped from the menu bar.
    await scenario({}, async (helper, caller) => {
      await hello(caller, "rome_app");
      await caller.call("w1", "windows", { lease });
      const release = wire.replies.findIndex((reply) => reply.method === "release");
      const released = await caller.call(String(wire.replies[release]?.id), "release", { lease });
      expect("replies", release, released);
      await caller.call("w2", "windows", { lease });
      const from = caller.received.length;
      helper.stop();
      for (const [index, { message }] of wire.events.entries())
        expect("events", index, await caller.next((event) => event.event === message.event, from));
    });

    // A request of another protocol is answered, and the connection closes.
    for (const [index, { request }] of wire.versionMismatch.entries())
      await scenario({}, async (_helper, caller) => {
        const from = caller.send(request);
        expect("versionMismatch", index, await caller.next((m) => m.id === request.id, from));
      });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  for (const section of ["replies", "failures", "events", "versionMismatch"])
    sections[section].forEach((_entry, index) => {
      if (!produced.has(`${section}[${index}]`))
        mismatches.push(`${section}[${index}]: no scenario produces it`);
    });
  return mismatches;
}
