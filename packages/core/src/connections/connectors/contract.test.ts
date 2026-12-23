// What the layers above a connector rely on, for every service whose accounts
// have tools. The ledger, the names, the registry and the service's own code
// run for real, and only the service's API is a fake.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRegistryImpl } from "../../apps/actions/registry.js";
import { createTestDb } from "../../test/db.js";
import { parseConnectionRequired } from "../connection-required.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import {
  ACCOUNT_TOOL_ACTION,
  CallRefused,
  Connectors,
  LONGEST_CALL_MS,
  registerAccountToolCall,
} from "./connectors.js";
import { currentCallOf } from "./old-calls.js";
import { nameConnector, signedInAccounts } from "../signed-in-accounts.js";
import { platformOf } from "../platform.js";
import { hashArgs } from "../../apps/actions/replay.js";
import { withForwardedApprovalId } from "../approved-send.js";
import { CredentialRejected } from "../errors.js";
import { NoAnswer } from "../service.js";
import { ConnectorNames } from "./names.js";
import { SERVICE_CASES, type ServiceCase } from "../../test/connector-services.js";
import { shopifyCase } from "../shopify/test-case.js";

const errorOf = (result: unknown) => (result as { error: string }).error;

/** Shopify, were its tools for apps alone. */
const forApps: ServiceCase = {
  ...shopifyCase,
  appOnly: true,
  old: undefined,
  descriptor() {
    const descriptor = shopifyCase.descriptor();
    const service = descriptor.service!;
    const tools: typeof service.tools = () =>
      service.tools().map((tool) => ({
        ...tool,
        rome: { ...tool.rome, appAccess: { sideEffects: "write" } },
      }));
    return { ...descriptor, service: { ...service, tools } } as typeof descriptor;
  },
};

describe.each(
  [...SERVICE_CASES, forApps].map((service) => {
    const { connectionKind: kind } = service.descriptor();
    return { kind, service, tools: service.appOnly ? "tools for apps" : "tools for agents" };
  }),
)("$kind, $tools", ({ kind, service }) => {
  /** What holds of tools that are actions. */
  const acts = it.runIf(!service.appOnly);
  const platform = platformOf(kind);
  const { call } = service;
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
    const names = new ConnectorNames(test.db);
    const descriptor = { ...service.descriptor(), severalAccounts: true };
    /** Rome as it starts over the same database. */
    const start = () => {
      const registry: ConnectionRegistry = new ConnectionRegistry({
        repository: new DrizzleConnectionsRepository(test.db),
        onEvent: (tx, event) => {
          if (event.kind === "connected" || event.kind === "fixed")
            nameConnector(names, registry, tx, event.connection, event.profile);
        },
      });
      registry.register(descriptor);
      const accounts = signedInAccounts(registry);
      const connectors = new Connectors({
        accounts,
        names,
        claimApproval: async (id, action, argsHash, card) =>
          approvals.delete([id, action, argsHash, JSON.stringify(card)].join()),
        offersCard: () => service.connectWith === "connect_service",
      });
      return { registry, accounts, connectors };
    };
    const approvals = new Set<string>();
    const { registry, accounts, connectors } = start();
    const actions = new ActionRegistryImpl();
    actions.provide(connectors);
    registerAccountToolCall(actions, (input) => connectors.callOf(input));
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
      connectors.callOf({
        service: platform,
        ...(account ? { account } : {}),
        tool: call.tool,
        args: call.args,
      });
    const prefixes = () => connectors.accounts().map(({ prefix }) => prefix);
    return {
      start,
      registry,
      accounts,
      connectors,
      approvals,
      actions,
      connect,
      run,
      byService,
      prefixes,
      descriptor,
    };
  }
  const prefix = async (connected: ReturnType<typeof rome>) => {
    await connected.connect("first");
    return connected.prefixes()[0];
  };

  acts("has its tools from the moment it is connected until it is disconnected", async () => {
    const { registry, actions, connect, run, prefixes } = rome();
    const id = await connect("first");
    const [name] = prefixes();
    const held = actions.get(`${name}:${call.tool}`)!;
    expect(await run(name)).toMatchObject({ status: "ok" });
    expect(actions.getForAgent(["*"]).some(({ config }) => config.name.startsWith(name))).toBe(
      true,
    );

    await registry.disconnect(id);
    expect(actions.list()).toEqual([ACCOUNT_TOOL_ACTION]);
    expect(actions.getForAgent(["*", `${name}:${call.tool}`])).toEqual([]);
    // A routine that names the tool is told what to connect.
    const gone = parseConnectionRequired(errorOf(await run(name)));
    expect(gone).toMatchObject({ state: "not_connected", connect: service.connectWith });
    expect(actions.get("nobody:call")).toBeUndefined();
    // Whoever still holds the action reaches nothing.
    const late = errorOf(await held.execute(call.args, {} as never));
    expect(parseConnectionRequired(late)).toMatchObject({
      kind,
      state: "not_connected",
      connect: service.connectWith,
    });
    expect(asked).toHaveLength(1);
  });

  acts("two accounts have tools of their own, and a call reaches the one it names", async () => {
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

  acts("a call by service reaches the account it names, and never picks one", async () => {
    const { connect, byService } = rome();
    const missing = errorOf(await byService());
    expect(parseConnectionRequired(missing)).toMatchObject({
      kind,
      state: "not_connected",
      connect: service.connectWith,
    });
    await connect("first");
    const { accountId, name } = service.account("second");
    expect(await byService()).toMatchObject({ status: "ok" });
    expect(errorOf(await byService(accountId))).toContain(`not "${accountId}"`);
    await connect("second");
    expect(asked).toHaveLength(1);
    expect(errorOf(await byService())).toContain(`(${name})`);
    expect(asked).toHaveLength(1);
    expect(await byService(accountId)).toMatchObject({ status: "ok" });
    expect(await byService(name.toUpperCase())).toMatchObject({ status: "ok" });
    expect(service.isFrom(asked.at(-1)!, "second")).toBe(true);
  });

  acts("a refused sign-in did not run, and the tools stay and say to reconnect", async () => {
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

  acts("runs for a routine, which adds its trigger's payload to the arguments", async () => {
    const connected = rome();
    const name = await prefix(connected);
    const args = { ...call.args, __triggerPayload: { at: "now" } };
    const action = connected.actions.get(`${name}:${call.tool}`)!;
    expect(await action.execute(args, {} as never)).toMatchObject({ status: "ok" });
    const byService = {
      service: platform,
      tool: call.tool,
      args: call.args,
      __triggerPayload: { at: "now" },
    };
    expect(
      await connected.actions.get(ACCOUNT_TOOL_ACTION)!.execute(byService, {} as never),
    ).toMatchObject({ status: "ok" });
  });

  acts("no answer leaves the outcome unknown, and nothing calls again", async () => {
    const connected = rome();
    const name = await prefix(connected);
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    const error = errorOf(await connected.run(name));
    expect(error).toContain("did not answer");
    expect(error.includes("outcome is unknown")).toBe(!call.readOnly);
    expect(asked).toHaveLength(1);
  });

  it("no host address that could be reached is a failure, not an unknown outcome", async () => {
    const { connect, connectors } = rome();
    const id = await connect("first");
    const tried = (code: string) => Object.assign(new Error(code), { code, syscall: "connect" });
    const errors = [tried("ETIMEDOUT"), tried("EAFNOSUPPORT")];
    answer = () => {
      const cause = Object.assign(new AggregateError(errors), { code: "ETIMEDOUT" });
      throw new TypeError("fetch failed", { cause });
    };
    const { isError, content } = await connectors.callTool(id, call.tool, call.args);
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("not sent");
  });

  it.each([
    "ENOTFOUND",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
  ])("a call that never left Rome (%s) is a failure, not an unknown outcome", async (code) => {
    const { connect, connectors } = rome();
    const id = await connect("first");
    answer = () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("no"), { code }) });
    };
    const { isError, content } = await connectors.callTool(id, call.tool, call.args);
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("not sent");
    expect(JSON.stringify(content)).not.toContain("unknown");
  });

  it("Rome's own code reads the outcome itself", async () => {
    const { connect, connectors, registry } = rome();
    const id = await connect("first");
    const direct = () => connectors.callTool(id, call.tool, call.args);
    expect(await direct()).not.toHaveProperty("isError");
    await expect(connectors.callTool(id, "no such tool", {})).rejects.toBeInstanceOf(CallRefused);
    answer = () => {
      throw new DOMException("timed out", "TimeoutError");
    };
    await expect(direct()).rejects.toBeInstanceOf(NoAnswer);
    answer = service.refusesSignIn;
    await expect(direct()).rejects.toBeInstanceOf(CredentialRejected);
    await registry.disconnect(id);
    await expect(direct()).rejects.toMatchObject({ reason: "not_connected" });
  });

  acts("an app of the same name keeps its own actions", async () => {
    const connected = rome();
    const { registry, connectors, actions } = connected;
    const name = `${await prefix(connected)}:${call.tool}`;
    const ofApp = { config: { ...actions.get(name)!.config, description: "the app's" } };
    actions.register({ ...ofApp, execute: async () => ({ status: "ok", data: "the app" }) });
    const run = () => actions.get(name)!.execute({}, {} as never);
    expect(await run()).toMatchObject({ data: "the app" });
    await registry.disconnect(connectors.accounts()[0].connectionId);
    expect(await run()).toMatchObject({ data: "the app" });
  });

  it("Rome's own code reaches the account of the connection it names", async () => {
    const { connect, connectors } = rome();
    const ids = { first: await connect("first"), second: await connect("second") };
    for (const which of ["second", "first"] as const) {
      await connectors.callTool(ids[which], call.tool, call.args);
      expect(service.isFrom(asked.at(-1)!, which)).toBe(true);
    }
  });

  it("a broken account keeps its name when Rome starts again", async () => {
    const connected = rome();
    const name = await prefix(connected);
    const [{ connectionId, account: before }] = connected.connectors.accounts();
    answer = service.refusesSignIn;
    const refused = connected.connectors.callTool(connectionId, call.tool, call.args);
    await expect(refused).rejects.toBeInstanceOf(CredentialRejected);
    await rs.waitFor(() => expect(connected.registry.all()[0].state()).toBe("broken"));
    const again = connected.start();
    await again.registry.load();
    expect(again.registry.all()[0].state()).toBe("broken");
    expect(again.connectors.accounts()).toMatchObject([{ prefix: name, account: before }]);
  });

  it.runIf(service.appOnly === true)("only apps reach its tools", async () => {
    const { connect, connectors, actions, byService, run, prefixes } = rome();
    const id = await connect("first");
    expect(actions.list()).toEqual([ACCOUNT_TOOL_ACTION]);
    expect(connectors.ofAgents(id)).toBeUndefined();
    expect(await run(prefixes()[0])).toBe("no tool");
    expect(errorOf(await byService())).toContain("no tool");
    expect(asked).toEqual([]);
    expect(await connectors.callTool(id, call.tool, call.args)).not.toHaveProperty("isError");
  });

  it("no tool that a worker may call by service outlasts its wait", async () => {
    const connected = rome();
    await connected.connect("first");
    for (const { rome: extra } of connected.connectors.accounts()[0].tools)
      if (!extra?.approval) expect(extra?.timeoutMs ?? 0).toBeLessThanOrEqual(LONGEST_CALL_MS);
  });

  acts("a routine that names another account never reaches the one connected", async () => {
    const { connect, accounts, connectors, prefixes } = rome();
    const { name } = service.account("second");
    const saved = { service: platform, account: name, tool: call.tool, args: call.args };
    const current = () => currentCallOf(accounts, connectors, ACCOUNT_TOOL_ACTION, saved);
    await connect("first");
    expect(current()).toBeNull();
    expect(errorOf(await connectors.callOf(saved))).toContain(`not "${name}"`);
    expect(asked).toEqual([]);
    await connect("second");
    expect(current()).toEqual({ actionName: `${prefixes()[1]}:${call.tool}`, args: call.args });
  });

  acts("a routine saved for a connection never reaches an account connected later", async () => {
    const { connect, registry, accounts, connectors, prefixes } = rome();
    const id = await connect("first");
    const saved = { service: platform, connection: id, tool: call.tool, args: call.args };
    const current = () => currentCallOf(accounts, connectors, ACCOUNT_TOOL_ACTION, saved);
    expect(current()).toEqual({ actionName: `${prefixes()[0]}:${call.tool}`, args: call.args });
    await registry.disconnect(id);
    await connect("second");
    expect(current()).toBeNull();
    expect(errorOf(await connectors.callOf(saved))).toContain("is no longer connected");
    // The account the call names is only said, never looked for.
    const naming = { ...saved, account: service.account("second").name };
    expect(connectors.meant(naming)).toEqual([]);
    expect(errorOf(await connectors.callOf(naming))).toContain(
      `saved for, ${naming.account}, is no longer connected`,
    );
    expect(asked).toEqual([]);
  });

  it.each(service.old ?? [])("a routine saved as $saved.name runs the account's tool", async ({
    saved,
    now,
  }) => {
    const { connect, accounts, connectors, prefixes } = rome();
    const current = () => currentCallOf(accounts, connectors, saved.name, saved.args);
    // Not connected: it goes by service, which says what to connect.
    const waiting = current()!;
    expect(waiting).toMatchObject({
      actionName: ACCOUNT_TOOL_ACTION,
      args: { service: platform, ...now },
    });
    const named = connectors.serviceOf(waiting.actionName, waiting.args);
    expect(named).toMatch(/^[a-z-]+$/);
    const again = () => currentCallOf(accounts, connectors, waiting.actionName, waiting.args);
    expect(again()).toBeNull();
    await connect("first");
    expect(again()).toEqual(current());
    expect(current()).toEqual({ actionName: `${prefixes()[0]}:${now.tool}`, args: now.args });
    expect(connectors.serviceOf(current()!.actionName, {})).toBe(named);
    expect(currentCallOf(accounts, connectors, "system:other", {})).toBeNull();
    expect(connectors.serviceOf("system:other", {})).toBeUndefined();
  });

  it.runIf(service.approved !== undefined)(
    "a tool with approval runs once for each approval",
    async () => {
      const { tool, args, invalid } = service.approved!;
      const connected = rome();
      const name = `${await prefix(connected)}:${tool}`;
      const { connectors, approvals, actions } = connected;
      const { untouched } = connectors.accounts()[0].tools.find((each) => each.name === tool)!.rome!
        .approval!;
      const action = actions.get(name)!;
      const approved = async (given: Record<string, unknown>) => {
        const card = await action.preview!(given);
        approvals.add(["approval-1", name, hashArgs(given), JSON.stringify(card)].join());
        return withForwardedApprovalId("approval-1", () => action.execute(given, {} as never));
      };
      expect(action.config.requiresApproval).toBe(true);
      expect(await action.preview!(args)).toMatchObject({ kind: "generic" });

      // Not approved, or approved for something else.
      const without = errorOf(await action.execute(args, {} as never));
      expect(without).toContain("no unused guardian approval");
      expect(without).toContain(untouched);
      // By service it is never run: the approval names the account's own action.
      const byService = await connectors.callOf({ service: platform, tool, args });
      expect(errorOf(byService)).toContain(name);
      // A call its schema refuses spends no approval.
      expect(errorOf(await approved(invalid))).toContain(untouched);
      expect(approvals.size).toBe(1);
      expect(asked).toEqual([]);

      expect(await approved(args)).toMatchObject({ status: "ok" });
      const sent = asked.length;
      expect(sent).toBeGreaterThan(0);
      const again = withForwardedApprovalId("approval-1", () => action.execute(args, {} as never));
      expect(errorOf(await again)).toContain("no unused guardian approval");
      expect(asked).toHaveLength(sent);
    },
  );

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
