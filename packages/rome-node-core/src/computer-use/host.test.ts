import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { ActionResponse } from "../actions.js";
import { isCapability } from "./contract.js";
import { FakeHelper } from "./test-support/fake-helper.js";
import { HelperConnection } from "./helper-client.js";
import { ComputerUseHost } from "./host.js";
import type { Caller } from "./protocol.js";

interface CoreHostFixture {
  capability: Record<string, unknown>;
  calls: { action: string; args: Record<string, unknown>; result: Record<string, unknown> }[];
  refusals: {
    action: string;
    response: { ok: false; code: string; message: string; details: Record<string, unknown> };
  }[];
  upgradeRequired: { action: string; args: unknown }[];
}

const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/core-host.json", import.meta.url), "utf8"),
) as CoreHostFixture;
const mark = fixture.capability.stopMark as string;
const nextMark = fixture.calls.find((call) => call.action === "computer.watch")!.result
  .stopMark as string;
const bindCall = fixture.calls.find((call) => call.action === "computer.bind")!;
const lease = bindCall.args.lease as Record<string, string>;

let dir: string;
let helper: FakeHelper;
let clock: number;

function host(caller: Caller = { kind: "rome_app", version: "1.0.0" }, peerSocket?: string) {
  return new ComputerUseHost({
    caller,
    platform: "darwin",
    now: () => clock,
    infoWaitMs: 1000,
    watchMs: 200,
    connect: (options) =>
      HelperConnection.open({
        ...options,
        socketPath: peerSocket ?? join(dir, "run", "helper.sock"),
        verifyPeer: async () => {},
      }),
  });
}

/** A refusal as the fixture writes it: the response's error, flattened next to `ok`. */
function flat(response: ActionResponse) {
  return response.ok ? response : { ok: false, ...response.error };
}

async function run(
  computer: ComputerUseHost,
  action: string,
  args: unknown,
  peer = "core-1",
  binary = false,
) {
  const prepared = computer.prepare(action, peer, args, binary ? new Uint8Array() : undefined)!;
  try {
    return await prepared.run();
  } finally {
    prepared.release();
  }
}

beforeEach(async () => {
  clock = 0;
  dir = mkdtempSync(join(tmpdir(), "rome-cu-host-"));
  helper = new FakeHelper({
    socketPath: join(dir, "run", "helper.sock"),
    now: () => clock,
    marks: [mark, nextMark],
    bindings: [bindCall.result.binding as string],
  });
  await helper.start();
});

afterEach(async () => {
  await helper.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the host against the Core and host fixture", () => {
  it("reports the fixture's capability from the helper's state", async () => {
    const computer = host();
    const { capability } = await computer.info("core-1");
    expect(isCapability(capability)).toBe(true);
    expect(capability).toEqual(fixture.capability);
    helper.setPermission("accessibility", false);
    expect((await computer.info("core-1")).capability.state).toBe("needs_permission");
    computer.disconnect();
  });

  it("answers every fixture call with the fixture's result", async () => {
    const computer = host();
    for (const { action, args, result } of fixture.calls) {
      if (action === "computer.watch") {
        const watching = run(computer, action, args);
        setTimeout(() => helper.stop(), 20);
        expect((await watching).response).toEqual({ type: "response", ok: true, result });
        continue;
      }
      expect((await run(computer, action, args)).response).toEqual({
        type: "response",
        ok: true,
        result,
      });
    }
    expect(helper.dispatches).toHaveLength(1);
    computer.disconnect();
  });

  it("answers the same action ID once, without acting twice", async () => {
    const computer = host();
    const act = fixture.calls.find((call) => call.action === "computer.act")!;
    await run(computer, "computer.bind", bindCall.args);
    const first = await run(computer, act.action, act.args);
    const again = await run(computer, act.action, act.args);
    expect(again.response).toEqual(first.response);
    expect(helper.dispatches).toHaveLength(1);
    computer.disconnect();
  });

  it("asks the helper again for an action ID it refused before sending input", async () => {
    const computer = host();
    const act = fixture.calls.find((call) => call.action === "computer.act")!;
    const holder = host();
    await run(holder, "computer.windows", { protocol: 2, lease: { ...lease, chat: "chat-2" } });
    expect((await run(computer, act.action, act.args)).response).toMatchObject({
      ok: false,
      error: { code: "busy" },
    });
    holder.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await run(computer, "computer.bind", bindCall.args);
    expect((await run(computer, act.action, act.args)).response).toMatchObject({
      ok: true,
      result: { dispatched: true },
    });
    expect(helper.dispatches).toHaveLength(1);
    computer.disconnect();
  });

  it("keeps the outcome of an action ended after input may have been sent", async () => {
    const computer = host();
    const act = fixture.calls.find((call) => call.action === "computer.act")!;
    await run(computer, "computer.bind", bindCall.args);
    clock += 30 * 60_000;
    helper.tick();
    const first = await run(computer, act.action, act.args);
    expect(first.response).toMatchObject({ ok: false, error: { code: "lease_ended" } });
    await run(computer, "computer.bind", bindCall.args);
    expect((await run(computer, act.action, act.args)).response).toEqual(first.response);
    expect(helper.dispatches).toHaveLength(0);
    computer.disconnect();
  });

  it("answers the fixture's refusals", async () => {
    const [busy, permission, ended] = fixture.refusals;
    const computer = host();

    const holder = host();
    await run(holder, "computer.windows", { protocol: 2, lease: { ...lease, chat: "chat-2" } });
    expect(flat((await run(computer, busy.action, bindCall.args)).response)).toEqual(busy.response);
    holder.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));

    helper.setPermission("screenRecording", false);
    const observe = { protocol: 2, lease, binding: bindCall.result.binding };
    expect(flat((await run(computer, permission.action, observe)).response)).toEqual(
      permission.response,
    );
    helper.setPermission("screenRecording", true);

    await run(computer, "computer.bind", bindCall.args);
    clock += 30 * 60_000;
    helper.tick();
    const act = fixture.calls.find((call) => call.action === ended.action)!;
    expect(flat((await run(computer, ended.action, act.args)).response)).toEqual(ended.response);
    computer.disconnect();
  });

  it("answers upgrade_required to every call of the old protocol", async () => {
    const computer = host();
    for (const { action, args } of fixture.upgradeRequired)
      expect((await run(computer, action, args)).response).toMatchObject({
        ok: false,
        error: { code: "upgrade_required", message: expect.stringContaining("Update Rome") },
      });
    expect(
      (await run(computer, "computer.windows", { protocol: 3, lease })).response,
    ).toMatchObject({
      ok: false,
      error: { code: "upgrade_required", message: expect.stringContaining("the Rome app") },
    });
    expect(computer.prepare("exec", "core-1", {})).toBeUndefined();
  });
});

describe("leases across connections", () => {
  it("answers busy to another connection that names the holder's chat", async () => {
    const first = host();
    const second = host();
    expect((await run(first, "computer.bind", bindCall.args, "core-1")).response.ok).toBe(true);
    expect(
      (await run(second, "computer.windows", { protocol: 2, lease }, "core-1")).response,
    ).toMatchObject({ ok: false, error: { code: "busy", details: { stopMark: mark } } });
    // Two Core peers of one host each have their own connection too.
    expect(
      (await run(first, "computer.windows", { protocol: 2, lease }, "core-2")).response,
    ).toMatchObject({ ok: false, error: { code: "busy" } });
    first.disconnect();
    second.disconnect();
  });

  it("refuses a call carrying the mark before a Stop, and takes the current one", async () => {
    const computer = host();
    await run(computer, "computer.windows", { protocol: 2, lease });
    helper.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stale = await run(computer, "computer.windows", {
      protocol: 2,
      lease: { ...lease, chat: "chat-3" },
    });
    expect(stale.response).toMatchObject({
      ok: false,
      error: { code: "stopped", details: { stopMark: nextMark } },
    });
    const current = await run(computer, "computer.windows", {
      protocol: 2,
      lease: { ...lease, chat: "chat-3", mark: nextMark },
    });
    expect(current.response.ok).toBe(true);
    computer.disconnect();
  });

  it("answers a watch at once without after, and when the mark changes", async () => {
    const computer = host();
    expect((await run(computer, "computer.watch", { protocol: 2 })).response).toEqual({
      type: "response",
      ok: true,
      result: { stopMark: mark },
    });
    expect((await run(computer, "computer.watch", { protocol: 2, after: mark })).response).toEqual({
      type: "response",
      ok: true,
      result: { stopMark: mark },
    });
    computer.disconnect();
  });

  it("returns a screenshot only over binary transport", async () => {
    const computer = host();
    await run(computer, "computer.bind", bindCall.args);
    const args = { protocol: 2, lease, binding: bindCall.result.binding, screenshot: true };
    expect((await run(computer, "computer.observe", args)).response).toMatchObject({
      ok: false,
      error: { code: "screenshot_requires_binary" },
    });
    const observed = await run(computer, "computer.observe", args, "core-1", true);
    expect(observed.response).toMatchObject({ ok: true, result: { stopMark: mark } });
    expect(observed.body.byteLength).toBe(33);
    computer.disconnect();
  });
});

describe("callers the helper does not admit", () => {
  it("reports off and refuses calls with not_admitted", async () => {
    const computer = host({ kind: "cli", version: "1.0.0" });
    expect((await computer.info("core-1")).capability).toMatchObject({ state: "off" });
    expect(helper.asks).toBe(0);
    clock += 10_000;
    expect(
      (await run(computer, "computer.windows", { protocol: 2, lease })).response,
    ).toMatchObject({ ok: false, error: { code: "not_admitted" } });
    expect(helper.asks).toBe(1);
  });

  it("asks about Allow any caller only for a window call, never for info or a watch", async () => {
    await helper.close();
    helper = new FakeHelper({
      socketPath: join(dir, "run", "helper.sock"),
      now: () => clock,
      marks: [mark, nextMark],
      authenticate: () => true,
    });
    await helper.start();
    const computer = host({ kind: "cli", version: "1.0.0" });
    for (let poll = 0; poll < 3; poll++) {
      expect((await computer.info("core-1")).capability).toMatchObject({ state: "off" });
      clock += 60_000;
      expect(
        (await run(computer, "computer.watch", { protocol: 2, after: mark })).response,
      ).toMatchObject({ ok: false, error: { code: "not_admitted" } });
      clock += 60_000;
    }
    expect(helper.asks).toBe(0);
    expect(
      (await run(computer, "computer.windows", { protocol: 2, lease })).response,
    ).toMatchObject({ ok: true });
    expect(helper.asks).toBe(1);
    expect((await computer.info("core-1")).capability).toMatchObject({ state: "on" });
    computer.disconnect();
  });

  it("names the helper when it answers in an older protocol", async () => {
    const socketPath = join(dir, "old", "helper.sock");
    mkdirSync(join(dir, "old"), { mode: 0o700 });
    const old = createServer((socket) => {
      socket.once("data", (chunk: Buffer) => {
        const request = JSON.parse(chunk.subarray(8, 8 + chunk.readUInt32BE(0)).toString());
        const reply = Buffer.from(
          JSON.stringify({
            v: 1,
            id: request.id,
            ok: false,
            error: { code: "unsupported_version" },
          }),
        );
        const header = Buffer.alloc(8);
        header.writeUInt32BE(reply.byteLength, 0);
        socket.end(Buffer.concat([header, reply]));
      });
    });
    await new Promise<void>((resolve) => old.listen(socketPath, resolve));
    chmodSync(socketPath, 0o600);
    const computer = host({ kind: "cli", version: "1.0.0" }, socketPath);
    expect(
      (await run(computer, "computer.windows", { protocol: 2, lease })).response,
    ).toMatchObject({
      ok: false,
      error: {
        code: "upgrade_required",
        message: expect.stringContaining("helper on this Mac is older"),
      },
    });
    await new Promise((resolve) => old.close(resolve));
  });
});
