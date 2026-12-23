// What the layers above a connector rely on, for every service whose accounts
// have tools. The ledger, the names, the registry and the service's own code
// run for real, and only the service's API is a fake.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { createTestDb } from "../../test/db.js";
import { parseConnectionRequired } from "../connection-required.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { Connectors, nameConnector } from "./connectors.js";
import { ConnectorNames } from "./names.js";
import { SERVICE_CASES } from "./test-services.js";

const errorOf = (result: unknown) => (result as { error: string }).error;

describe.each(
  SERVICE_CASES.map((service) => ({ kind: service.descriptor().connectionKind, service })),
)("$kind", ({ kind, service }) => {
  const { call } = service;
  let asked: { url: URL; headers: Headers }[] = [];
  let answer: () => Response;
  let close = () => {};

  beforeEach(() => {
    asked = [];
    answer = service.answers;
    rs.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      asked.push({ url: new URL(input), headers: new Headers(init?.headers) });
      return answer();
    });
  });
  afterEach(() => {
    rs.unstubAllGlobals();
    close();
  });

  function rome() {
    const test = createTestDb();
    close = test.close;
    const names = new ConnectorNames(test.db);
    const registry: ConnectionRegistry = new ConnectionRegistry({
      repository: new DrizzleConnectionsRepository(test.db),
      onEvent: (tx, event) => {
        if (event.kind === "connected" || event.kind === "fixed")
          nameConnector(names, registry, tx, event.connection, event.profile);
      },
    });
    const descriptor = { ...service.descriptor(), severalAccounts: true };
    registry.register(descriptor);
    const connectors = new Connectors({ registry, names, claimApproval: async () => false });
    const actions = new ActionRegistryImpl();
    actions.provide(connectors);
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
    /** Runs the tool of the account with `prefix`, or says there is none. */
    const run = async (prefix: string) =>
      (await actions.get(`${prefix}:${call.tool}`)?.execute(call.args, {} as never)) ?? "no tool";
    const byService = (account?: string) =>
      connectors.callOf({ service: kind, ...(account ? { account } : {}), ...call });
    const prefixes = () => connectors.accounts().map(({ prefix }) => prefix);
    return { registry, actions, connect, run, byService, prefixes, descriptor };
  }
  const prefix = async (connected: ReturnType<typeof rome>) => {
    await connected.connect("first");
    return connected.prefixes()[0];
  };

  it("has its tools as soon as it is connected, and none as soon as it is disconnected", async () => {
    const { registry, actions, connect, run, prefixes } = rome();
    const id = await connect("first");
    const [name] = prefixes();
    const held = actions.get(`${name}:${call.tool}`)!;
    expect(await run(name)).toMatchObject({ status: "ok" });
    expect(actions.getForAgent(["*"]).map(({ config }) => config.name)).toContain(held.config.name);

    await registry.disconnect(id);
    expect(await run(name)).toBe("no tool");
    expect(actions.list()).toEqual([]);
    // Whoever still holds the action reaches nothing.
    const late = errorOf(await held.execute(call.args, {} as never));
    expect(parseConnectionRequired(late)).toMatchObject({ kind, state: "not_connected" });
    expect(asked).toHaveLength(1);
  });

  it("two accounts have tools of their own, and a call reaches the one it names", async () => {
    const { connect, run, actions, prefixes } = rome();
    await connect("first");
    await connect("second");
    expect(prefixes()[1]).toBe(service.secondPrefix);
    expect(await run(service.secondPrefix)).toMatchObject({ status: "ok" });
    expect(asked.every((request) => service.isFrom(request, "second"))).toBe(true);
    expect(await run(prefixes()[0])).toMatchObject({ status: "ok" });
    expect(service.isFrom(asked.at(-1)!, "first")).toBe(true);
    expect(actions.get(`${service.secondPrefix}:${call.tool}`)!.config.description).toContain(
      service.account("second").name,
    );
  });

  it("keeps its tools' names for good, and no other account gets them", async () => {
    const { connect, registry, prefixes } = rome();
    const id = await connect("first");
    const [first] = prefixes();
    await registry.disconnect(id);
    await connect("second");
    expect(prefixes()).toEqual([service.secondPrefix]);
    await connect("first");
    expect(prefixes()).toEqual([service.secondPrefix, first]);
  });

  it("a call by service reaches the account it names, and never picks one", async () => {
    const { connect, byService } = rome();
    const missing = errorOf(await byService());
    expect(parseConnectionRequired(missing)).toMatchObject({
      kind,
      state: "not_connected",
      connect: "connect_service",
    });
    await connect("first");
    const { accountId, name } = service.account("second");
    expect(await byService()).toMatchObject({ status: "ok" });
    expect(errorOf(await byService(accountId))).toContain(`not ${accountId}`);
    await connect("second");
    expect(asked).toHaveLength(1);
    expect(errorOf(await byService())).toContain(`(${name})`);
    expect(asked).toHaveLength(1);
    expect(await byService(accountId)).toMatchObject({ status: "ok" });
    expect(service.isFrom(asked.at(-1)!, "second")).toBe(true);
  });

  it("a refused sign-in did not run, and the tools stay and say to reconnect", async () => {
    const connected = rome();
    const { run, prefixes } = connected;
    const name = await prefix(connected);
    answer = service.refusesSignIn;
    expect(errorOf(await run(name))).toContain("did not run");
    await rs.waitFor(async () =>
      expect(parseConnectionRequired(errorOf(await run(name)))).toMatchObject({
        state: "broken",
        connect: "settings",
      }),
    );
    expect(prefixes()).toEqual([name]);
  });

  it("runs for a routine, which adds its trigger's payload to the arguments", async () => {
    const connected = rome();
    const name = await prefix(connected);
    const args = { ...call.args, __triggerPayload: { at: "now" } };
    const action = connected.actions.get(`${name}:${call.tool}`)!;
    expect(await action.execute(args, {} as never)).toMatchObject({ status: "ok" });
  });

  it("no answer leaves the outcome unknown, and nothing calls again", async () => {
    const connected = rome();
    const name = await prefix(connected);
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(errorOf(await connected.run(name))).toMatch(/did not answer .*outcome is unknown/);
    expect(asked).toHaveLength(1);
  });

  it("a call that never left Rome is a failure, not an unknown outcome", async () => {
    const connected = rome();
    const name = await prefix(connected);
    answer = () => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    };
    const error = errorOf(await connected.run(name));
    expect(error).toContain("not sent");
    expect(error).not.toContain("unknown");
  });

  it("an account whose record no longer reads costs no other its tools", async () => {
    const { connect, descriptor, prefixes } = rome();
    await connect("first");
    await connect("second");
    descriptor.reviveProfile = () => {
      throw new Error("does not read");
    };
    expect(prefixes()).toHaveLength(2);
  });
});
