// What the layers above the connection layer rely on, for every service whose accounts
// have tools. The ledger, the registry and the service's own code run for real,
// and only the service's API is a fake.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { NO_EVENTS } from "../../test/no-events.js";
import { SERVICE_CASES } from "../../test/service-cases.js";
import { createTestDb } from "../../test/db.js";
import { parseConnectionRequired } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { NoAnswer } from "../service-adapter.js";
import { heldConnections } from "../held-connections.js";
import { type NotRun, RomeConnections, type ToolCall } from "./connections.js";

describe.each(
  SERVICE_CASES.map((service) => ({ kind: service.descriptor().connectionKind, service })),
)("$kind", ({ kind, service }) => {
  const { call } = service;
  const [first, second] = [service.account("first"), service.account("second")];
  let asked: { url: URL; headers: Headers }[] = [];
  let answer: () => Response;
  let close = () => {};

  let home: string;
  beforeEach(() => {
    asked = [];
    answer = service.answers;
    // A tool may save a file, which goes under the home folder.
    home = mkdtempSync(join(tmpdir(), "rome-contract-"));
    rs.stubEnv("HOME", home);
    rs.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      asked.push({ url: new URL(input), headers: new Headers(init?.headers) });
      return answer();
    });
  });
  afterEach(() => {
    rs.unstubAllGlobals();
    rs.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    close();
  });

  function rome() {
    const test = createTestDb();
    close = test.close;
    // Every service takes two here, also the one whose account is Rome's own.
    const descriptor = { ...service.descriptor(), romesOwnAccount: false };
    const approvals = new Set<string>();
    /** Rome as it starts over the same database. */
    const start = () => {
      const registry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(test.db),
      });
      registry.register(descriptor);
      const connections = new RomeConnections({
        events: NO_EVENTS,
        held: heldConnections(registry),
        claimApproval: async (id, exact, card) =>
          approvals.delete(JSON.stringify([id, exact, card])),
        offersCard: () => service.connectWith === "connect_service",
      });
      return { registry, connections };
    };
    const { registry, connections } = start();
    const connect = async (which: "first" | "second") => {
      const { credential, profile } = service.account(which);
      const connection = await registry.giveGrant(
        kind,
        undefined,
        descriptor.grant,
        credential,
        profile,
        { newConnection: true },
      );
      return connection.id;
    };
    const run = (over: Partial<ToolCall> = {}) =>
      Effect.runPromise(
        connections.callTool({ service: service.id, tool: call.tool, args: call.args, ...over }),
      );
    const refused = (over: Partial<ToolCall> = {}) =>
      Effect.runPromise(
        Effect.flip(
          connections.callTool({ service: service.id, tool: call.tool, args: call.args, ...over }),
        ),
      ) as Promise<NotRun>;
    return { start, registry, connections, approvals, connect, run, refused, descriptor };
  }

  it("is a service whose accounts have one set of tools", async () => {
    const { connections, connect } = rome();
    expect(connections.services()).toMatchObject([{ id: service.id }]);
    expect(connections.tools()).toEqual([]);
    await connect("first");
    const alone = connections.tools();
    await connect("second");
    expect(connections.list()).toEqual([
      { service: service.id, account: first.name, state: "working" },
      { service: service.id, account: second.name, state: "working" },
    ]);
    const tools = connections.tools();
    expect(tools.map(({ name }) => name)).toEqual(alone.map(({ name }) => name));
    for (const tool of tools) {
      expect(tool.service).toBe(service.id);
      expect(tool.accounts.map(({ account }) => account)).toEqual([first.name, second.name]);
    }
  });

  it("a call reaches the account it names", async () => {
    const { connect, run } = rome();
    await connect("first");
    await connect("second");
    for (const which of ["second", "first"] as const) {
      const before = asked.length;
      expect(await run({ account: service.account(which).name })).not.toHaveProperty("isError");
      const sent = asked.slice(before);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.every((request) => service.isFrom(request, which))).toBe(true);
    }
    await run({ account: second.name.toUpperCase() });
    expect(service.isFrom(asked.at(-1)!, "second")).toBe(true);
  });

  it("a call that names no account runs while there is one, and never picks", async () => {
    const { connect, run, refused } = rome();
    await connect("first");
    expect(await run()).not.toHaveProperty("isError");
    const before = asked.length;
    await connect("second");
    expect(await refused()).toMatchObject({
      reason: "which_account",
      accounts: [first.name, second.name],
    });
    expect(asked).toHaveLength(before);
  });

  it("an account that is not connected is not run on another", async () => {
    const { connect, registry, connections, run, refused } = rome();
    const none = await refused();
    expect(none.reason).toBe("not_connected");
    expect(parseConnectionRequired(none.message)).toMatchObject({
      kind,
      state: "not_connected",
      connect: service.connectWith,
    });
    const id = await connect("first");
    const other = await refused({ account: second.name });
    expect(other.reason).toBe("not_connected");
    expect(other.message).toContain(second.name);
    expect(other.message).not.toContain(first.name);
    await registry.disconnect(id);
    expect(connections.list()).toEqual([]);
    expect(await refused({ account: first.name })).toMatchObject({ reason: "not_connected" });
    expect(asked).toEqual([]);
    // Connected again, the account is the same one.
    await connect("first");
    expect(await run({ account: first.name })).not.toHaveProperty("isError");
  });

  it("a refused sign-in did not run, and the account stays and says to reconnect", async () => {
    const { connect, connections, refused, start } = rome();
    await connect("first");
    answer = service.refusesSignIn;
    expect(await refused()).toMatchObject({
      reason: "needs_reconnect",
      message: expect.stringContaining("did not run"),
    });
    await rs.waitFor(async () =>
      expect(parseConnectionRequired((await refused()).message)).toMatchObject({
        state: "broken",
        connect: "settings",
      }),
    );
    const broken = [{ service: service.id, account: first.name, state: "needs_reconnect" }];
    expect(connections.list()).toEqual(broken);
    expect(connections.tools()).not.toEqual([]);
    const again = start();
    await again.registry.load();
    expect(again.connections.list()).toEqual(broken);
  });

  it("no answer leaves the outcome unknown, and nothing calls again", async () => {
    const { connect, refused } = rome();
    await connect("first");
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(await refused()).toBeInstanceOf(NoAnswer);
    expect(asked).toHaveLength(1);
  });

  it("a caller that stops waiting is back at once, and the service got the call once", async () => {
    const { connect, connections } = rome();
    await connect("first");
    let answerNow = (_response: Response) => {};
    const late = new Promise<Response>((resolve) => {
      answerNow = resolve;
    });
    rs.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      asked.push({ url: new URL(input), headers: new Headers(init?.headers) });
      return late;
    });
    const stop = new AbortController();
    const waiting = Effect.runPromise(
      connections.callTool({ service: service.id, tool: call.tool, args: call.args }),
      { signal: stop.signal },
    );
    const back = expect(waiting).rejects.toBeDefined();
    await rs.waitFor(() => expect(asked).toHaveLength(1));
    stop.abort();
    // The service has not answered yet.
    await back;
    answerNow(service.answers());
    await new Promise((resolve) => setTimeout(resolve));
    expect(asked).toHaveLength(1);
  });

  it("no host address that could be reached is a failure, not an unknown outcome", async () => {
    const { connect, run } = rome();
    await connect("first");
    const tried = (code: string) => Object.assign(new Error(code), { code, syscall: "connect" });
    const errors = [tried("ETIMEDOUT"), tried("EAFNOSUPPORT")];
    answer = () => {
      const cause = Object.assign(new AggregateError(errors), { code: "ETIMEDOUT" });
      throw new TypeError("fetch failed", { cause });
    };
    const { isError, content } = await run();
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("not sent");
  });

  it.each([
    "ENOTFOUND",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
  ])("a call that never left Rome (%s) is a failure, not an unknown outcome", async (code) => {
    const { connect, run } = rome();
    await connect("first");
    answer = () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("no"), { code }) });
    };
    const { isError, content } = await run();
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("not sent");
    expect(JSON.stringify(content)).not.toContain("unknown");
  });

  it("the App SDK reaches the connection it names, and reads how the call ended", async () => {
    const { connect, connections, registry } = rome();
    const ids = { first: await connect("first"), second: await connect("second") };
    const on = (id: string, tool = call.tool) => connections.callToolOn(id, tool, call.args);
    for (const which of ["second", "first"] as const) {
      expect(await on(ids[which])).not.toHaveProperty("isError");
      expect(service.isFrom(asked.at(-1)!, which)).toBe(true);
    }
    await expect(on(ids.first, "no such tool")).rejects.toMatchObject({ reason: "unknown_tool" });
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    await expect(on(ids.first)).rejects.toBeInstanceOf(NoAnswer);
    answer = service.refusesSignIn;
    await expect(on(ids.first)).rejects.toBeInstanceOf(CredentialRejected);
    await registry.disconnect(ids.first);
    await expect(on(ids.first)).rejects.toMatchObject({ reason: "not_connected" });
  });

  it.each(service.old ?? [])("a call saved as $saved.name reaches the same account", async ({
    saved,
    now,
  }) => {
    const { connect, descriptor, run } = rome();
    const { connection: _connection, ...current } = descriptor.oldCalls![saved.name](saved.args);
    expect(current).toEqual(now);
    await connect("first");
    if (now.account !== undefined) await connect("second");
    await run(current);
    expect(service.isFrom(asked.at(-1)!, "first")).toBe(true);
  });

  it.runIf(service.approved !== undefined)(
    "a tool with approval runs once for each approval of the account and the call",
    async () => {
      const { tool, args, invalid } = service.approved!;
      const { connect, connections, approvals, run, refused } = rome();
      await connect("first");
      await connect("second");
      const account = first.name;
      expect(connections.tools().find(({ name }) => name === tool)).toMatchObject({
        needsApproval: true,
      });

      const { reason, card } = await refused({ account, tool, args });
      expect(reason).toBe("needs_approval");
      expect(JSON.stringify(card)).toContain(account);
      const approve = () =>
        approvals.add(
          JSON.stringify(["approval-1", { service: service.id, account, tool, args }, card]),
        );
      approve();
      const approval = "approval-1";
      // Not for another account, and a call its schema refuses spends none.
      expect(await refused({ account: second.name, tool, args, approval })).toMatchObject({
        reason: "needs_approval",
      });
      const bad = await refused({ account, tool, args: invalid, approval });
      expect(bad.reason).toBe("bad_arguments");
      expect(bad.card).toBeUndefined();
      expect(approvals.size).toBe(1);
      expect(asked).toEqual([]);

      expect(await run({ account, tool, args, approval })).not.toHaveProperty("isError");
      const sent = asked.length;
      expect(sent).toBeGreaterThan(0);
      expect(await refused({ account, tool, args, approval })).toMatchObject({
        reason: "needs_approval",
      });
      expect(asked).toHaveLength(sent);
    },
  );

  it("an account whose record no longer reads costs no other its tools", async () => {
    const { connect, descriptor, connections } = rome();
    await connect("first");
    await connect("second");
    descriptor.reviveProfile = () => {
      throw new Error("does not read");
    };
    expect(connections.list()).toHaveLength(2);
  });
});
