import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@rstest/core";
import { helperRefusalOrder, leaseEndReasons } from "./contract.js";
import { FAKE_HELPER_LIMITS, FakeHelper } from "./test-support/fake-helper.js";
import {
  fakeHelperMismatches,
  type WireFixture as Fixture,
} from "./test-support/wire-conformance.js";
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
    expect(wire.refusalOrder).toEqual([...helperRefusalOrder]);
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

describe("the fake helper's Allow any caller question", () => {
  let dir: string;
  let helper: FakeHelper | undefined;
  afterEach(async () => {
    await helper?.close();
    helper = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("asks only from a hello that may ask, at most once every 10 minutes", async () => {
    dir = mkdtempSync(join(tmpdir(), "rome-cu-fake-"));
    let clock = 0;
    let answer: boolean | undefined;
    const socketPath = join(dir, "run", "helper.sock");
    helper = new FakeHelper({
      socketPath,
      now: () => clock,
      marks: [wire.lease.mark],
      authenticate: () => answer,
    });
    await helper.start();
    const caller = { kind: "cli" as const, version: "1.0.0" };
    const open = (ask?: boolean) =>
      HelperConnection.open({ caller, socketPath, verifyPeer: async () => {}, ask });
    answer = true;
    await expect(open(false)).rejects.toMatchObject({ code: "not_admitted" });
    expect(helper.asks).toBe(0);
    // Nobody answers the first question, which is not a decline. The next hello within 10 minutes
    // does not ask again.
    answer = undefined;
    await expect(open()).rejects.toMatchObject({ code: "not_admitted" });
    expect(helper.asks).toBe(1);
    answer = true;
    clock += FAKE_HELPER_LIMITS.allowAnyCallerAskIntervalMs - 1;
    await expect(open()).rejects.toMatchObject({ code: "not_admitted" });
    expect(helper.asks).toBe(1);
    clock += 1;
    const connection = await open();
    expect(connection.admittedVia).toBe("any_caller");
    expect(helper.asks).toBe(2);
    connection.close();
  });
});

describe("the fake helper's conformance check", () => {
  const copy = () => structuredClone(wire) as unknown as Fixture;

  it("finds no difference between the fake and the fixture", async () => {
    expect(await fakeHelperMismatches(copy())).toEqual([]);
  });

  it.each([
    [
      "a reply field",
      (fixture: Fixture) => {
        const state = fixture.replies.find((reply) => reply.method === "state")!;
        (state.message.result as Record<string, unknown>).lease = "active";
      },
      "replies[1]",
    ],
    [
      "a failure's extra",
      (fixture: Fixture) => {
        const limited = fixture.failures.find((failure) => failure.code === "rate_limited")!;
        (limited.message.error as Record<string, unknown>).retryAfterMs = 300_000;
      },
      "failures[4]",
    ],
    [
      "an event",
      (fixture: Fixture) => {
        fixture.events.find(({ message }) => message.event === "lease_ended")!.message.reason =
          "sleep";
      },
      "events[1]",
    ],
    [
      "the side a version mismatch names",
      (fixture: Fixture) => {
        (fixture.versionMismatch[0].reply.error as Record<string, unknown>).update = "helper";
      },
      "versionMismatch[0]",
    ],
    [
      "a limit",
      (fixture: Fixture) => {
        fixture.limits.idleMs = 600_000;
      },
      "limits",
    ],
    [
      "the refusal order",
      (fixture: Fixture) => {
        fixture.refusalOrder.reverse();
      },
      "refusalOrder",
    ],
    [
      "by adding a failure",
      (fixture: Fixture) => {
        const message = { v: 2, id: "r9", ok: false, error: { code: "busy" } };
        fixture.failures.push({ id: "r9", code: "busy", message });
      },
      "failures[6]: no scenario produces it",
    ],
  ])("fails when the fixture changes %s without the fake", async (_name, mutate, where) => {
    const fixture = copy();
    mutate(fixture);
    const mismatches = await fakeHelperMismatches(fixture);
    expect(mismatches.some((mismatch) => mismatch.startsWith(where))).toBe(true);
  });
});
