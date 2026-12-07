import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@rstest/core";
import { leaseEndReasons, refusalOrder } from "./contract.js";
import { FAKE_HELPER_LIMITS, FakeHelper } from "./test-support/fake-helper.js";
import { encodeFrame, FrameDecoder } from "./frames.js";
import { HelperConnection } from "./helper-client.js";
import { type JsonObject, makeRequest, type Method, parseMessage } from "./protocol.js";

interface WireFixture {
  protocol: number;
  frameLimits: { metadata: number; binary: number };
  lease: Record<string, string>;
  requests: { method: Method; params?: unknown; message: JsonObject }[];
  replies: { method: Method; id: string; result: JsonObject; message: JsonObject }[];
  failures: { id: string | null; code: string; extra?: JsonObject; message: JsonObject }[];
  events: { message: JsonObject }[];
  refusalOrder: string[];
  leaseEndReasons: string[];
  limits: Record<string, number>;
  versionMismatch: { request: JsonObject; reply: JsonObject }[];
}

const wire = JSON.parse(
  readFileSync(new URL("../../native/fixtures/wire-protocol.json", import.meta.url), "utf8"),
) as WireFixture;

describe("the host's codec against the helper wire fixture", () => {
  it("speaks the fixture's protocol, limits and orders", () => {
    expect(wire.protocol).toBe(2);
    expect(wire.refusalOrder).toEqual([...refusalOrder]);
    expect(wire.leaseEndReasons).toEqual([...leaseEndReasons]);
    expect(wire.limits).toEqual(FAKE_HELPER_LIMITS);
  });

  it("writes each fixture request exactly", () => {
    for (const { method, params, message } of wire.requests)
      expect(makeRequest(message.id as string, method, params as never)).toEqual(message);
  });

  it("reads each fixture reply, failure and event", () => {
    for (const { method, result, message } of wire.replies)
      expect(parseMessage(message, method)).toEqual({ kind: "reply", id: message.id, result });
    const methods = Object.fromEntries(
      wire.requests.map(({ message, method }) => [message.id, method]),
    );
    for (const { id, code, extra, message } of wire.failures) {
      const parsed = parseMessage(message, id === null ? undefined : methods[id]);
      expect(parsed.kind).toBe("failure");
      if (parsed.kind !== "failure") continue;
      expect(parsed.error.code).toBe(code);
      expect(parsed.error.details).toEqual(extra ?? {});
    }
    for (const { message } of wire.events) {
      const parsed = parseMessage(message);
      expect(parsed.kind).toBe("event");
    }
  });

  it("reads a reply of another protocol as upgrade_required naming the side to update", () => {
    for (const v of [1, 3]) {
      const parsed = parseMessage({ v, id: "r1", ok: true, result: {} }, "state");
      expect(parsed).toMatchObject({ kind: "failure", error: { code: "upgrade_required" } });
      if (parsed.kind === "failure")
        expect(parsed.error.details.update).toBe(v === 1 ? "helper" : "caller");
    }
    for (const { reply } of wire.versionMismatch) {
      const parsed = parseMessage(reply, "hello");
      expect(parsed).toMatchObject({ kind: "failure", error: { code: "upgrade_required" } });
    }
  });

  it("refuses a frame over the fixture's limits", () => {
    expect(() => encodeFrame({ text: "x".repeat(wire.frameLimits.metadata) })).toThrow(
      "frame_limit",
    );
  });
});

describe("the fake helper against the helper wire fixture", () => {
  let dir: string;
  let helper: FakeHelper | undefined;
  afterEach(async () => {
    await helper?.close();
    helper = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(options: Partial<ConstructorParameters<typeof FakeHelper>[0]> = {}) {
    dir = mkdtempSync(join(tmpdir(), "rome-cu-fake-"));
    helper = new FakeHelper({
      socketPath: join(dir, "run", "helper.sock"),
      marks: [wire.lease.mark],
      ...options,
    });
    await helper.start();
    return helper;
  }

  /** Sends raw frames and collects every message until the helper closes or `count` arrive. */
  async function exchange(requests: JsonObject[], count: number): Promise<JsonObject[]> {
    const socket = createConnection(join(dir, "run", "helper.sock"));
    const received: JsonObject[] = [];
    return new Promise((resolve, reject) => {
      const decoder = new FrameDecoder((message) => () => {
        received.push(message);
        if (received.length === count) {
          socket.destroy();
          resolve(received);
        }
      });
      socket.on("data", (chunk: Buffer) => decoder.push(chunk));
      socket.on("error", reject);
      socket.on("close", () => resolve(received));
      socket.on("connect", () => {
        for (const request of requests) socket.write(encodeFrame(request));
      });
    });
  }

  it("answers the fixture's version mismatches and closes", async () => {
    await start();
    for (const { request, reply } of wire.versionMismatch)
      expect(await exchange([request], 1)).toEqual([reply]);
  });

  it("answers the fixture's requests with replies the host reads", async () => {
    await start({ authenticate: () => true });
    const methods = new Map(wire.requests.map(({ message, method }) => [message.id, method]));
    const replies = await exchange(
      wire.requests.map(({ message }) => message),
      wire.requests.length,
    );
    // r4 turns Allow any caller off, which demotes this connection for the calls after it.
    const outcomes = replies.map((reply) => {
      const parsed = parseMessage(reply, methods.get(reply.id as string)!);
      return [reply.id, parsed.kind === "failure" ? parsed.error.code : parsed.kind];
    });
    expect(outcomes).toEqual([
      ["r1", "reply"],
      ["r2", "reply"],
      ["r3", "reply"],
      ["r4", "reply"],
      ["r5", "not_admitted"],
      ["r6", "not_admitted"],
      ["r7", "not_admitted"],
    ]);
    expect(replies.find((reply) => reply.id === "r1")).toMatchObject({
      ok: true,
      result: { protocol: 2, admitted: true, via: "any_caller", stopMark: wire.lease.mark },
    });
  });

  it("refuses an unadmitted caller everything but asking, and asks once per decline", async () => {
    const fake = await start();
    const socketPath = join(dir, "run", "helper.sock");
    fake.settings.switch = false;
    fake.setPermission("screenRecording", false);
    const caller = { kind: "cli" as const, version: "1.0.0" };
    const verifyPeer = async () => {};
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(HelperConnection.open({ caller, socketPath, verifyPeer })).rejects.toMatchObject(
        {
          code: "not_admitted",
        },
      );
    expect(fake.asks).toBe(1);
    expect(fake.guidesOpened).toBe(0);
    const replies = await exchange(
      [
        { v: 2, id: "s", method: "state" },
        { v: 2, id: "w", method: "windows", params: { lease: wire.lease } },
      ],
      2,
    );
    expect(replies.map((reply) => (reply.error as JsonObject).code)).toEqual([
      "not_admitted",
      "not_admitted",
    ]);
  });
});
