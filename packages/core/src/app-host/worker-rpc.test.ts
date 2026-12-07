import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, it, expect, rs } from "@rstest/core";
import { context, propagation, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { runWithCurrentActionContext } from "@rome-os/app-runtime";
import { WorkerRpcServer, type WorkerRpcServices } from "../apps/actions/worker-rpc.js";
import { chatWorkerCalls } from "./chat-calls.js";
import { connectionWorkerCalls } from "./connection-calls.js";
import { sessionWorkerCalls, type SessionWorkerCallsDeps } from "./session-calls.js";
import { emailConnection } from "./accounts-service.js";
import { IpcRpc, type IpcMessage, type IpcTransport } from "../apps/actions/ipc.js";
import { ActionEngine } from "../apps/actions/engine.js";
import { replayContext, type ReplayStore } from "../apps/actions/replay.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { EventBus, type BusEvent } from "../events/event-bus.js";
import { EventCatalog } from "../event-catalog.js";
import { EventService } from "../events/event-service.js";
import { AppLifecycleService } from "../apps/lifecycle-service.js";
import { buildAction } from "../test/kit/index.js";
import {
  getCurrentHookInvocationContext,
  runWithHookInvocationContext,
} from "../core/hook-recursion.js";
import type { ActionResult } from "../apps/actions/types.js";
import type { ActionWorkerPayload } from "../apps/actions/worker-protocol.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import {
  ACTION_ROOT_DISPATCH_METHOD,
  ActionWorkerCoordinator,
  registerActionSubprocessHost,
} from "../apps/actions/action-subprocess.js";
import {
  createActionEngineRepos,
  installTestSpanHarness,
  type SpanHarness,
} from "../test/helpers.js";

interface SubprocessEngine {
  executeInSubprocess(...args: unknown[]): Promise<ActionResult>;
}

// An in-memory IPC channel standing in for a forked worker: the server serves
// one end, and the test calls from the other like a worker would.
function connect(
  server: WorkerRpcServer,
  assignedAction?: () => ActionWorkerPayload | undefined,
): IpcRpc {
  const toMain = new Set<(message: IpcMessage) => void>();
  const toWorker = new Set<(message: IpcMessage) => void>();
  const end = (
    inbox: Set<(message: IpcMessage) => void>,
    outbox: Set<(message: IpcMessage) => void>,
  ): IpcTransport => ({
    connected: true,
    send(message) {
      queueMicrotask(() => {
        for (const listener of outbox) listener(message);
      });
    },
    onMessage(listener) {
      inbox.add(listener);
      return () => inbox.delete(listener);
    },
    onDisconnect: () => () => undefined,
  });
  server.register(new IpcRpc(end(toMain, toWorker), "main", { assignedAction }));
  return new IpcRpc(end(toWorker, toMain), "worker");
}

async function rpc(
  worker: IpcRpc,
  method: string,
  params: unknown,
): Promise<{ result?: unknown; error?: string }> {
  try {
    return { result: await worker.call(method, params) };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

// The RPC server now only validates wire params and delegates to the
// coordinators, so we wire it with the *real* EventService / AppLifecycleService
// over real bus+catalog and a faked AppManager. Tests then assert on the
// observable effect (the bus received the event, the catalog surfaces it, the
// AppManager was driven) rather than on the handler internals.
function makeServer(
  overrides: {
    eventBus?: EventBus;
    eventCatalog?: EventCatalog;
    eventService?: EventService;
    appManager?: { setEnabled: ReturnType<typeof rs.fn>; install?: ReturnType<typeof rs.fn> };
    appStore?: {
      listListings: ReturnType<typeof rs.fn>;
      getListing: ReturnType<typeof rs.fn>;
    };
    hasRegisteredAction?: ReturnType<typeof rs.fn>;
    isExplicitAction?: ReturnType<typeof rs.fn>;
    canonicalActionName?: ReturnType<typeof rs.fn>;
    validateActionArgs?: ReturnType<typeof rs.fn>;
    notify?: { send: ReturnType<typeof rs.fn> };
    channelsService?: unknown;
    connectionRegistry?: unknown;
    agentNames?: unknown;
    appConnections?: unknown;
    appIdForAction?: (actionName: string) => string | null;
    sendApprovalCard?: WorkerRpcServices["sendApprovalCard"];
  } = {},
) {
  const eventBus = overrides.eventBus ?? new EventBus();
  const eventCatalog = overrides.eventCatalog ?? new EventCatalog();
  const appManager = overrides.appManager ?? { setEnabled: rs.fn(async () => {}) };
  const appStore = overrides.appStore ?? {
    listListings: rs.fn(async () => ({
      status: 200,
      body: { available: true, browseOrigin: "https://store.example", listings: [] },
    })),
    getListing: rs.fn(async () => ({
      status: 200,
      body: { available: true, browseOrigin: "https://store.example" },
    })),
  };
  const services = {
    eventService: overrides.eventService ?? new EventService(eventBus, eventCatalog),
    // catalog/db are only touched by uninstall --purge, which these tests don't
    // exercise, so stub them.
    appLifecycle: new AppLifecycleService(appManager as never, {} as never, {} as never),
    appStore,
    hasRegisteredAction: overrides.hasRegisteredAction ?? rs.fn(() => false),
    isExplicitAction: overrides.isExplicitAction ?? rs.fn(() => false),
    canonicalActionName: overrides.canonicalActionName ?? rs.fn(() => undefined),
    validateActionArgs: overrides.validateActionArgs ?? rs.fn(() => null),
    backendTurnRunner: { runAndDeliver: rs.fn() },
    notify: overrides.notify ?? { send: rs.fn() },
    sendApprovalCard: overrides.sendApprovalCard ?? rs.fn(async () => {}),
    privateOwnerOf: async () => null,
  } as unknown as WorkerRpcServices & SessionWorkerCallsDeps;
  return {
    // Chats' and Connections' calls ride the same worker boundary, which is
    // what captures the calling action and the person it stands for.
    server: new WorkerRpcServer(services, {
      // Read at call time, so a test may swap a dependency after setup.
      ...sessionWorkerCalls(services),
      ...chatWorkerCalls({
        channelsService: overrides.channelsService as never,
        chatSettings: {} as never,
        agentNames: overrides.agentNames as never,
      }),
      ...connectionWorkerCalls({
        appConnections: overrides.appConnections as never,
        appIdForAction: overrides.appIdForAction ?? (() => null),
        connectionRegistry: overrides.connectionRegistry as never,
        emailConnectionId: () =>
          emailConnection(
            overrides.connectionRegistry as never,
            ((connection: { service: string }) => connection.service) as never,
          )?.id,
      }),
    }),
    services,
    eventBus,
    eventCatalog,
    appManager,
    appStore,
  };
}

describe("WorkerRpcServer App connection identity", () => {
  it("derives the App from the Core-captured action and rejects a spoofed App id", async () => {
    const list = rs.fn(async (appId: string) => ({
      ok: true,
      value: { connections: [{ connectionId: appId }] },
    }));
    const invoke = rs.fn(async () => ({
      ok: true,
      value: { status: "ok", executionId: "connection-execution" },
    }));
    const appConnections = {
      list,
      describe: rs.fn(),
      operations: rs.fn(),
      invoke,
    };
    const { server } = makeServer({
      appConnections,
      appIdForAction: (actionName) => (actionName === "app-b:work" ? "app-b" : null),
    });
    const worker = connect(server);
    const store = {
      actionName: "app-b:work",
      executionId: "execution-1",
      rootExecutionId: "execution-1",
      initiator: "app:app-a",
      actor: { kind: "guardian", userId: "guardian", via: "cookie" } as const,
      channelContext: { channel: "webchat", threadId: "thread-1", channelUserId: "guardian" },
      sessionId: "session-1",
      turnId: "turn-1",
      agentName: "main",
      channelThreadKey: "webchat:thread-1",
    };

    const result = await actionExecutionContext.run(store, () =>
      worker.call("connections.app.list", { limit: 1 }),
    );
    expect(result).toEqual({
      ok: true,
      value: { connections: [{ connectionId: "app-b" }] },
    });
    expect(list).toHaveBeenCalledWith("app-b", { limit: 1 });

    const spoofed = await actionExecutionContext.run(store, () =>
      rpc(worker, "connections.app.list", { limit: 1, callerAppId: "app-a" }),
    );
    expect(spoofed.result).toEqual({
      ok: false,
      error: {
        code: "invalid_input",
        message: "The App connection request is invalid.",
        retryable: false,
      },
    });
    expect(list).toHaveBeenCalledTimes(1);

    const contextSpoof = await actionExecutionContext.run(store, () =>
      runWithCurrentActionContext({ actionName: "app-a:work", callerAppId: "app-a" } as never, () =>
        worker.call("connections.app.list", { limit: 1 }),
      ),
    );
    expect(contextSpoof).toEqual({
      ok: true,
      value: { connections: [{ connectionId: "app-b" }] },
    });
    expect(list).toHaveBeenLastCalledWith("app-b", { limit: 1 });

    expect(
      await actionExecutionContext.run(store, () =>
        worker.call("connections.app.list", { limit: 0 }),
      ),
    ).toEqual({
      ok: false,
      error: {
        code: "invalid_input",
        message: "The App connection request is invalid.",
        retryable: false,
      },
    });
    expect(list).toHaveBeenCalledTimes(2);

    await actionExecutionContext.run(store, () =>
      worker.call("connections.app.invoke", {
        connectionId: "connection-1",
        identity: "account",
        operation: "documents.create",
        requestId: "request-1",
      }),
    );
    expect(invoke).toHaveBeenCalledWith(
      "app-b",
      expect.objectContaining({ operation: "documents.create" }),
      expect.objectContaining({
        actor: store.actor,
        channelContext: store.channelContext,
        sessionId: "session-1",
        turnId: "turn-1",
        agentName: "main",
        channelThreadKey: "webchat:thread-1",
      }),
    );
  });

  it("denies a connection RPC outside an App-owned action", async () => {
    const list = rs.fn();
    const { server } = makeServer({
      appConnections: { list, describe: rs.fn(), operations: rs.fn(), invoke: rs.fn() },
      appIdForAction: () => null,
    });
    const result = await connect(server).call("connections.app.list", {});
    expect(result).toMatchObject({ ok: false, error: { code: "access_denied" } });
    expect(list).not.toHaveBeenCalled();
  });
});

describe("WorkerRpcServer param validation", () => {
  it("forwards a pinned Store source to create without an install call", async () => {
    const install = rs.fn();
    const { server, services } = makeServer({ appManager: { setEnabled: rs.fn(), install } });
    const create = rs.spyOn(services.appLifecycle, "create").mockResolvedValue({} as never);
    const fake = connect(server);
    const params = {
      appId: "ray-calendar",
      name: "@ray/calendar",
      from: { listingId: "@alice/calendar", version: "1.0.0", contentHash: "a".repeat(64) },
    };
    expect((await rpc(fake, "apps.create", params)).error).toBeUndefined();
    expect(create).toHaveBeenCalledWith(params);
    expect(install).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    null,
    [],
    {},
    { appId: "" },
    { appId: "calendar", listingId: "calendar", version: "1.0.0", contentHash: "a".repeat(64) },
    { listingId: "calendar", version: "1.0.0" },
    { listingId: "calendar", version: "latest", contentHash: "a".repeat(64) },
    { listingId: "https://attacker.example/app", version: "1.0.0", contentHash: "a".repeat(64) },
    { listingId: "calendar", version: "1.0.0", contentHash: "invalid" },
    { appId: "calendar", expectedSource: null },
    { appId: "calendar", expectedSource: { listingId: "calendar", version: "1.0.0" } },
    { appId: "calendar", prompt: "untrusted instructions" },
  ])("rejects a mixed or unpinned Remix source %#", async (from) => {
    const { server, services } = makeServer();
    const create = rs.spyOn(services.appLifecycle, "create");
    const fake = connect(server);
    expect(
      (await rpc(fake, "apps.create", { appId: "ray-calendar", name: "@ray/calendar", from }))
        .error,
    ).toMatch(/invalid params/);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([false, true])("normalizes the confirmed hash for installed=%s", async (installed) => {
    const { server, services } = makeServer();
    const create = rs.spyOn(services.appLifecycle, "create").mockResolvedValue({} as never);
    const fake = connect(server);
    const pin = { listingId: "@alice/calendar", version: "1.0.0", contentHash: "A".repeat(64) };
    const from = installed ? { appId: pin.listingId, expectedSource: pin } : pin;
    const params = { appId: "ray-calendar", name: "@ray/calendar", from };

    expect((await rpc(fake, "apps.create", params)).error).toBeUndefined();
    const normalized = { ...pin, contentHash: "a".repeat(64) };
    expect(create).toHaveBeenCalledWith({
      ...params,
      from: installed ? { appId: pin.listingId, expectedSource: normalized } : normalized,
    });
  });

  it("preserves a canonical Remix source and expected pin across RPC", async () => {
    const { server, services } = makeServer();
    const create = rs.spyOn(services.appLifecycle, "create").mockResolvedValue({} as never);
    const fake = connect(server);
    const params = {
      appId: "ray-calendar",
      name: "@ray/calendar",
      from: {
        appId: "@alice/calendar",
        expectedSource: {
          listingId: "@alice/calendar",
          version: "1.0.0",
          contentHash: "a".repeat(64),
        },
      },
    };
    expect((await rpc(fake, "apps.create", params)).error).toBeUndefined();
    expect(create).toHaveBeenCalledWith(params);
  });
  it("rejects a mixed template/remix create shape at the RPC boundary", async () => {
    const { server } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "apps.create", {
      appId: "ray-calendar",
      rootPath: "/projects/apps/ray-calendar",
      template: "default",
      name: "@ray/calendar",
      from: { appId: "calendar" },
    });

    expect(response.result).toBeUndefined();
    expect(response.error).toMatch(/apps\.create: invalid params/);
  });

  describe("approvals.sendCard", () => {
    it("has main send a worker's approval card, and refuses one with no approval", async () => {
      const sendApprovalCard = rs.fn(async () => {});
      const { server } = makeServer({ sendApprovalCard });
      const fake = connect(server);
      const card = {
        approvalId: "ap-1",
        actionName: "deploy",
        preview: { kind: "generic", title: "Deploy", summary: "Ship it" },
        channelContext: { channel: "telegram", threadId: "t1" },
      };

      await rpc(fake, "approvals.sendCard", card);
      const refused = await rpc(fake, "approvals.sendCard", { actionName: "deploy" });

      expect(sendApprovalCard).toHaveBeenCalledTimes(1);
      expect(sendApprovalCard).toHaveBeenCalledWith(card);
      expect(refused.error).toMatch(/approvals\.sendCard: invalid params/);
    });
  });

  describe("channels.*", () => {
    it("serves the channel list, sends and reads by channel name", async () => {
      const service = {
        list: rs.fn(async () => [{ name: "discord", sendable: true }]),
        send: rs.fn(async () => ({ messageId: "m1" })),
        query: rs.fn(async () => []),
      };
      const { server } = makeServer({ channelsService: service });
      const fake = connect(server);

      const listed = await rpc(fake, "channels.list", {});
      const sent = await rpc(fake, "channels.send", {
        channel: "discord",
        chatId: "c1",
        message: { text: "hi" },
      });
      await rpc(fake, "channels.query", {
        channel: "discord",
        since: "2026-09-29T10:00:00.000Z",
        limit: 5,
      });

      expect(listed.result).toEqual([{ name: "discord", sendable: true }]);
      expect(sent.result).toEqual({ messageId: "m1" });
      expect(service.send).toHaveBeenCalledWith("discord", "c1", { text: "hi" });
      expect(service.query).toHaveBeenCalledWith("discord", {
        since: new Date("2026-09-29T10:00:00.000Z"),
        limit: 5,
      });
    });

    it("sends and reads by account, and refuses an account missing its id", async () => {
      const service = {
        send: rs.fn(async () => ({ messageId: "m1" })),
        query: rs.fn(async () => []),
      };
      const { server } = makeServer({ channelsService: service });
      const fake = connect(server);
      const account = { platform: "telegram", id: "8123" };

      await rpc(fake, "channels.send", { channel: account, chatId: "c1", message: { text: "hi" } });
      await rpc(fake, "channels.query", { channel: account });
      const refused = await rpc(fake, "channels.query", { channel: { platform: "telegram" } });

      expect(service.send).toHaveBeenCalledWith(account, "c1", { text: "hi" });
      expect(service.query).toHaveBeenCalledWith(account, {});
      expect(refused.error).toMatch(/channels\.query: invalid params/);
      expect(service.query).toHaveBeenCalledTimes(1);
    });

    it("ingests inbound email through the email Connection, and skips without one", async () => {
      const ingest = rs.fn(async () => ({ status: "accepted" }));
      // Its record has an opaque id, as for an account connected after
      // another was removed, so it is found by its connection kind.
      const email = {
        id: "email-1",
        service: "4f1c",
        connectionKind: "email",
        status: () => ({ chat: { state: "unlocked" } }),
      };
      const withEmail = makeServer({ connectionRegistry: { all: () => [email], ingest } });
      const without = makeServer({ connectionRegistry: { all: () => [], ingest } });
      const fakeWith = connect(withEmail.server);
      const fakeWithout = connect(without.server);
      const params = { rawBody: "raw", signature: "sig" };

      const accepted = await rpc(fakeWith, "channels.email.ingestInbound", params);
      const skipped = await rpc(fakeWithout, "channels.email.ingestInbound", params);

      expect(accepted.result).toEqual({ status: "accepted" });
      expect(ingest).toHaveBeenCalledWith("email-1", params);
      expect(skipped.result).toEqual({ status: "skipped", reason: "channel_inactive" });
      expect(ingest).toHaveBeenCalledTimes(1);
    });

    it("rejects a read with no channel", async () => {
      const { server } = makeServer({ channelsService: { query: rs.fn() } });
      const fake = connect(server);

      const response = await rpc(fake, "channels.query", {});

      expect(response.error).toMatch(/channels\.query: invalid params/);
    });

    it("refuses a query naming a Connection, which it cannot honour", async () => {
      const query = rs.fn(async () => []);
      const { server } = makeServer({ channelsService: { query } });
      const fake = connect(server);

      const response = await rpc(fake, "channels.query", {
        channel: "telegram_user",
        connectionId: "tg-b",
      });

      expect(response.error).toMatch(/channels\.query: invalid params/);
      expect(query).not.toHaveBeenCalled();
    });

    it("resolves an agent's name, refusing anything but a name", async () => {
      const resolve = rs.fn(async () => ({ status: "none" }));
      const { server } = makeServer({ agentNames: { resolve } });
      const fake = connect(server);

      const found = await rpc(fake, "agentNames.resolve", { name: "atlas" });
      const empty = await rpc(fake, "agentNames.resolve", { name: "" });
      const stray = await rpc(fake, "agentNames.resolve", { name: "atlas", channel: "whatsapp" });

      expect(found.result).toEqual({ status: "none" });
      expect(resolve).toHaveBeenCalledWith("atlas");
      expect(empty.error).toMatch(/agentNames\.resolve: invalid params/);
      expect(stray.error).toMatch(/agentNames\.resolve: invalid params/);
      expect(resolve).toHaveBeenCalledTimes(1);
    });
  });

  it("enables an app and echoes the result when params are valid", async () => {
    const { server, appManager } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "apps.setEnabled", { appId: "demo", enabled: false });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ appId: "demo", enabled: false });
    expect(appManager.setEnabled).toHaveBeenCalledWith("demo", false);
  });

  it("runs apps.setEnabled under the caller's hook chain", async () => {
    let seen: unknown = "unset";
    const appManager = {
      setEnabled: rs.fn(async () => {
        seen = getCurrentHookInvocationContext();
      }),
    };
    const { server } = makeServer({ appManager });
    const fake = connect(server);
    const hookInvocationContext = {
      rootInvocationId: "root-1",
      depth: 1,
      chain: [{ hookType: "app", appId: "demo", hookName: "app-started" }],
    };

    const response = await rpc(fake, "apps.setEnabled", {
      appId: "demo",
      enabled: true,
      hookInvocationContext,
    });

    expect(response.error).toBeUndefined();
    expect(appManager.setEnabled).toHaveBeenCalledWith("demo", true);
    expect(seen).toEqual(hookInvocationContext);
  });

  it("runs apps.install without a hook chain when the caller sent none", async () => {
    let seen: unknown = "unset";
    const appManager = {
      setEnabled: rs.fn(async () => {}),
      install: rs.fn(async () => {
        seen = getCurrentHookInvocationContext();
        return { appId: "demo" };
      }),
    };
    const { server } = makeServer({ appManager });
    const fake = connect(server);
    const stale = {
      rootInvocationId: "stale",
      depth: 3,
      chain: [{ hookType: "app", appId: "other", hookName: "app-started" }],
    };
    // A pooled worker's IPC callbacks run in the async context of whatever
    // forked it, here a stale hook chain.
    const response = await runWithHookInvocationContext(stale, () =>
      rpc(fake, "apps.install", { source: { mode: "bundle", path: "/tmp/demo" } }),
    );

    expect(response.error).toBeUndefined();
    expect(appManager.install).toHaveBeenCalled();
    expect(seen).toBeUndefined();
  });

  it("rejects apps.setEnabled with a malformed hook chain without touching the service", async () => {
    const { server, appManager } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "apps.setEnabled", {
      appId: "demo",
      enabled: true,
      hookInvocationContext: { rootInvocationId: "root-1", depth: -1, chain: [] },
    });

    expect(response.error).toContain("apps.setEnabled: invalid params");
    expect(appManager.setEnabled).not.toHaveBeenCalled();
  });

  it("rejects apps.setEnabled when enabled is missing without touching the service", async () => {
    const { server, appManager } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "apps.setEnabled", { appId: "demo" });

    expect(response.result).toBeUndefined();
    expect(response.error).toContain("apps.setEnabled: invalid params");
    expect(appManager.setEnabled).not.toHaveBeenCalled();
  });

  it("rejects apps.setEnabled when enabled is not a boolean", async () => {
    const { server, appManager } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "apps.setEnabled", { appId: "demo", enabled: "yes" });

    expect(response.error).toContain("invalid params");
    expect(appManager.setEnabled).not.toHaveBeenCalled();
  });

  it("forwards the exact AgentSession identity for the assigned execution", async () => {
    const { server, services } = makeServer({});
    const target = {
      agentName: "main",
      sessionId: "agent-session-1",
      channel: "webchat",
      threadId: "sess-1",
    };
    const dispatch = {
      actionName: "system:resume_session",
      args: target,
      context: { executionId: "e-1" },
    };
    const worker = connect(server, () => dispatch);
    const params = { ...target, prompt: "continue" };
    const response = await actionExecutionContext.run(
      {
        ...dispatch.context,
        actionName: dispatch.actionName,
        rootExecutionId: "e-1",
        initiator: "routine",
      },
      () => rpc(worker, "session.continue", params),
    );
    expect(response).toEqual({ result: { ok: true } });
    expect(services.backendTurnRunner.runAndDeliver).toHaveBeenCalledWith(params, undefined);
  });

  it("continues an ordinary app worker's session for its actor without consent resume authority", async () => {
    const { server, services } = makeServer({});
    const actor = { kind: "visitor", accountId: "v", email: "v@example.com" } as const;
    const dispatch = {
      actionName: "notes:follow_up",
      args: {},
      context: { executionId: "notes-1", actor },
    };
    const worker = connect(server, () => dispatch);
    const params = {
      agentName: "main",
      sessionId: "notes-session",
      channel: "webchat",
      threadId: "notes-chat",
      prompt: "Summarize my notes",
    };
    services.eventRoutineFor = rs.fn(async () => "consent-routine");
    const response = await actionExecutionContext.run(
      {
        ...dispatch.context,
        actionName: dispatch.actionName,
        rootExecutionId: "notes-1",
        initiator: "routine",
      },
      () => rpc(worker, "session.continue", { ...params, resumeRoutineId: "consent-routine" }),
    );
    expect(response).toEqual({ result: { ok: true } });
    expect(services.backendTurnRunner.runAndDeliver).toHaveBeenCalledWith(params, { actor });
    expect(services.eventRoutineFor).not.toHaveBeenCalled();
  });

  it("forwards the exact AgentSession identity for session.continue without an action context", async () => {
    const { server, services } = makeServer({});
    const params = {
      agentName: "main",
      sessionId: "agent-session-1",
      channel: "webchat",
      threadId: "sess-1",
      prompt: "continue",
    };
    expect(await rpc(connect(server), "session.continue", params)).toEqual({
      result: { ok: true },
    });
    expect(services.backendTurnRunner.runAndDeliver).toHaveBeenCalledWith(params, undefined);
  });

  it("binds the resumed actor, routine and target to main's live dispatch on the calling worker", async () => {
    const { server, services } = makeServer({});
    const actor = { kind: "visitor", accountId: "acct-v", email: "v@example.com" } as const;
    const target = {
      agentName: "main",
      sessionId: "agent-session-1",
      channel: "webchat",
      threadId: "sess-1",
    };
    const dispatch = {
      actionName: "system:resume_session",
      args: target,
      context: { executionId: "e-1", actor },
    };
    let assigned: ActionWorkerPayload | undefined = dispatch;
    const worker = connect(server, () => assigned);
    const other = connect(server, () => ({ ...dispatch, context: { executionId: "e-2" } }));
    services.eventRoutineFor = rs.fn(async () => "routine-1");
    const params = { ...target, prompt: "remind" };
    const call = (peer: IpcRpc, turn = params) =>
      actionExecutionContext.run(
        {
          actionName: dispatch.actionName,
          executionId: "e-1",
          rootExecutionId: "e-1",
          initiator: "routine",
        },
        () => rpc(peer, "session.continue", turn),
      );

    expect((await call(other)).error).toContain("not assigned");
    expect((await call(worker, { ...params, threadId: "other" })).error).toContain("target");
    expect(services.backendTurnRunner.runAndDeliver).not.toHaveBeenCalled();
    expect((await call(worker)).result).toEqual({ ok: true });
    expect(services.backendTurnRunner.runAndDeliver).toHaveBeenCalledWith(params, {
      actor,
      resumeRoutineId: "routine-1",
    });
    assigned = undefined;
    expect((await call(worker)).error).toContain("not assigned");
    expect(services.backendTurnRunner.runAndDeliver).toHaveBeenCalledTimes(1);
  });

  it("rejects session.continue without the exact AgentSession identity", async () => {
    const { server, services } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "session.continue", {
      agentName: "main",
      channel: "webchat",
      threadId: "sess-1",
      prompt: "continue",
    });

    expect(response.error).toContain("session.continue: invalid params");
    expect(services.backendTurnRunner.runAndDeliver).not.toHaveBeenCalled();
  });

  it("answers actions.has from the main action registry", async () => {
    const hasRegisteredAction = rs.fn((name: string) => name === "send_message");
    const { server } = makeServer({ hasRegisteredAction });
    const fake = connect(server);

    const response = await rpc(fake, "actions.has", { actionName: "send_message" });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ hasAction: true });
    expect(hasRegisteredAction).toHaveBeenCalledWith("send_message");
  });

  it("answers actions.canonicalName from the main action registry", async () => {
    const canonicalActionName = rs.fn((name: string) =>
      name === "resume_session" ? "system:resume_session" : undefined,
    );
    const { server } = makeServer({ canonicalActionName });
    const fake = connect(server);

    const known = await rpc(fake, "actions.canonicalName", { actionName: "resume_session" });
    const unknown = await rpc(fake, "actions.canonicalName", { actionName: "nope" });

    expect(known.result).toEqual({ canonicalName: "system:resume_session" });
    expect(unknown.result).toEqual({ canonicalName: null });
  });

  it("answers actions.isExplicit from the main action registry", async () => {
    const isExplicitAction = rs.fn((name: string) => name === "execute_root_script");
    const { server } = makeServer({ isExplicitAction });
    const fake = connect(server);

    const response = await rpc(fake, "actions.isExplicit", { actionName: "execute_root_script" });

    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ explicit: true });
    expect(isExplicitAction).toHaveBeenCalledWith("execute_root_script");
  });

  it("answers actions.validateArgs from the main action registry", async () => {
    const validateActionArgs = rs.fn((_name: string, args: Record<string, unknown>) =>
      typeof args.prompt === "string" ? null : "prompt is required",
    );
    const { server } = makeServer({ validateActionArgs });
    const fake = connect(server);

    const invalid = await rpc(fake, "actions.validateArgs", {
      actionName: "coding_task",
      args: {},
    });
    const valid = await rpc(fake, "actions.validateArgs", {
      actionName: "coding_task",
      args: { prompt: "fix the test" },
    });

    expect(invalid.error).toBeUndefined();
    expect(invalid.result).toEqual({ error: "prompt is required" });
    expect(valid.result).toEqual({ error: null });
    expect(validateActionArgs).toHaveBeenCalledWith("coding_task", {});
  });

  it("rejects actions.validateArgs without an args object", async () => {
    const validateActionArgs = rs.fn(() => null);
    const { server } = makeServer({ validateActionArgs });
    const fake = connect(server);

    const response = await rpc(fake, "actions.validateArgs", { actionName: "coding_task" });

    expect(response.error).toContain("actions.validateArgs: invalid params");
    expect(validateActionArgs).not.toHaveBeenCalled();
  });

  it("forwards appStore.listListings when params are valid", async () => {
    const { server, appStore } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "appStore.listListings", {
      query: "calendar",
      limit: 5,
      includeInstalledState: true,
    });

    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({ status: 200 });
    expect(appStore.listListings).toHaveBeenCalledWith({
      query: "calendar",
      limit: 5,
      includeInstalledState: true,
    });
  });

  it("rejects appStore.listListings when limit is invalid", async () => {
    const { server, appStore } = makeServer({});
    const fake = connect(server);

    const response = await rpc(fake, "appStore.listListings", { limit: 0 });

    expect(response.result).toBeUndefined();
    expect(response.error).toContain("appStore.listListings: invalid params");
    expect(appStore.listListings).not.toHaveBeenCalled();
  });
});

describe("WorkerRpcServer calls from other contexts", () => {
  it("serves a call another context passes in", async () => {
    const { services } = makeServer({});
    const server = new WorkerRpcServer(services, {
      "probe.echo": async (params) => ({ echoed: params }),
    });
    const fake = connect(server);

    const response = await rpc(fake, "probe.echo", { n: 1 });

    expect(response.result).toEqual({ echoed: { n: 1 } });
  });

  it("refuses a call whose name a built-in method already takes", () => {
    const { services } = makeServer({});
    expect(() => new WorkerRpcServer(services, { "actions.has": async () => ({}) })).toThrow(
      "WorkerRPC: method actions.has is already served",
    );
  });
});

describe("WorkerRpcServer events.publish", () => {
  it("publishes a well-formed BusEvent and acks", async () => {
    const bus = new EventBus();
    const received: BusEvent[] = [];
    bus.subscribe((e) => received.push(e));
    const { server } = makeServer({ eventBus: bus });
    const fake = connect(server);

    const response = await rpc(fake, "events.publish", {
      name: "order.created",
      source: "connector",
      payload: { orderId: 1 },
    });

    expect(received).toHaveLength(1);
    expect(received[0].name).toBe("order.created");
    expect(received[0].source).toBe("connector");
    expect(received[0].payload).toEqual({ orderId: 1 });
    expect(typeof received[0].emittedAt).toBe("string");
    expect(response.result).toEqual({ accepted: true });
    expect(response.error).toBeUndefined();
  });

  it("defaults payload to an empty object when omitted", async () => {
    const bus = new EventBus();
    const received: BusEvent[] = [];
    bus.subscribe((e) => received.push(e));
    const { server } = makeServer({ eventBus: bus });
    const fake = connect(server);

    await rpc(fake, "events.publish", { name: "ping", source: "sys" });

    expect(received[0].payload).toEqual({});
  });

  it("rejects a publish missing name or source and emits nothing", async () => {
    const bus = new EventBus();
    let published = 0;
    bus.subscribe(() => published++);
    const { server } = makeServer({ eventBus: bus });
    const fake = connect(server);

    const missingName = await rpc(fake, "events.publish", { source: "sys" });
    const missingSource = await rpc(fake, "events.publish", { name: "x" });

    expect(published).toBe(0);
    expect(missingName.error).toContain("events.publish: invalid params");
    expect(missingName.error).toContain("name");
    expect(missingSource.error).toContain("events.publish: invalid params");
    expect(missingSource.error).toContain("source");
  });

  it("starts event-triggered actions outside the pooled worker's stale replay context", async () => {
    const bus = new EventBus();
    const { server } = makeServer({ eventBus: bus });
    class PooledWorker extends EventEmitter {
      pid = 345_678;
      connected = true;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      sent: Array<{ type?: string; reqId?: string }> = [];

      send(message: { type?: string }, callback?: (error: Error | null) => void): boolean {
        this.sent.push(message);
        callback?.(null);
        if (message.type === "shutdown") {
          this.connected = false;
          this.exitCode = 0;
          queueMicrotask(() => this.emit("exit", 0, null));
        }
        return true;
      }
    }
    const worker = new PooledWorker();
    const registry = new ActionRegistryImpl();
    registry.register(buildAction("routine_action"));
    const actionEngine = new ActionEngine(registry, createActionEngineRepos(), {
      processRole: "main",
      workerWarmPoolSize: 1,
      actionWorkerFork: () => worker as unknown as ChildProcess,
    });
    actionEngine.setWorkerRpcServer(server);
    const executeInSubprocess = rs
      .spyOn(actionEngine as unknown as SubprocessEngine, "executeInSubprocess")
      .mockResolvedValue({ status: "ok" });
    let routineRun: Promise<unknown> | undefined;
    let observedReplayRoot: string | undefined;
    bus.subscribe(() => {
      observedReplayRoot = replayContext.getStore()?.rootExecutionId;
      routineRun = actionEngine.run("routine_action", {}, { rootExecutionId: "fresh-root" });
    });

    const staleStore: ReplayStore = {
      rootExecutionId: "stale-root",
      journalId: "stale-root",
      rootActionName: "unrelated_action",
      rootArgs: {},
      journal: [],
      nextSequence: 0,
      replayIndex: 0,
      mode: "record",
    };
    actionEngine.startWorkerWarmPool();
    // ChildProcess IPC callbacks run under the async resource created by
    // fork(), so a pooled worker's request can arrive inside a stale context.
    replayContext.run(staleStore, () => {
      worker.emit("message", {
        type: "rpc_request",
        reqId: "publish-1",
        method: "events.publish",
        params: { name: "github.pull_request", source: "connector", payload: {} },
      });
    });
    await rs.waitFor(() =>
      expect(worker.sent.some((message) => message.reqId === "publish-1")).toBe(true),
    );
    await rs.waitFor(() => expect(routineRun).toBeDefined());
    await routineRun;
    await actionEngine.stopWorkerWarmPool();

    expect(observedReplayRoot).toBeUndefined();
    expect(executeInSubprocess).toHaveBeenCalledTimes(1);
    expect(executeInSubprocess.mock.calls[0][0]).toMatchObject({
      rootExecutionId: "fresh-root",
      isRoot: true,
    });
  });
});

describe("WorkerRpcServer trace context", () => {
  class PooledWorker extends EventEmitter {
    pid = 345_679;
    connected = true;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    sent: Array<{ type?: string; reqId?: string; result?: unknown }> = [];

    send(message: { type?: string }, callback?: (error: Error | null) => void): boolean {
      this.sent.push(message);
      callback?.(null);
      if (message.type === "shutdown") {
        this.connected = false;
        this.exitCode = 0;
        queueMicrotask(() => this.emit("exit", 0, null));
      }
      return true;
    }
  }

  // A main ActionEngine with one pooled fake worker. executeInSubprocess only
  // accepts the root and reports success, so the span under test is main's own
  // `action:*` span.
  function mainWithPooledWorker(actionName: string) {
    const worker = new PooledWorker();
    const registry = new ActionRegistryImpl();
    registry.register(buildAction(actionName));
    const engine = new ActionEngine(registry, createActionEngineRepos(), {
      processRole: "main",
      workerWarmPoolSize: 1,
      actionWorkerFork: () => worker as unknown as ChildProcess,
      tracer: trace.getTracer("rome"),
    });
    rs.spyOn(engine as unknown as SubprocessEngine, "executeInSubprocess").mockImplementation(
      async (...args: unknown[]) => {
        const onRootAccepted = args[3] as (() => void) | undefined;
        onRootAccepted?.();
        return { status: "ok" };
      },
    );
    return { worker, engine };
  }

  // Two spans from unrelated traces. `forkContext` holds an ended span, like
  // the context main re-enters on every `message` callback of a pooled worker.
  // `traceCarrier` names the span the worker is running when it calls main.
  function forkAndWorkerSpans() {
    const tracer = trace.getTracer("worker-rpc-test");
    const forkSpan = tracer.startSpan("fork-time-request", undefined, ROOT_CONTEXT);
    forkSpan.end();
    const workerSpan = tracer.startSpan("worker-action", undefined, ROOT_CONTEXT);
    const traceCarrier: Record<string, string> = {};
    propagation.inject(trace.setSpan(ROOT_CONTEXT, workerSpan), traceCarrier);
    workerSpan.end();
    return {
      forkContext: trace.setSpan(ROOT_CONTEXT, forkSpan),
      workerSpan: workerSpan.spanContext(),
      traceCarrier,
    };
  }

  it("parents an event-triggered action span to the publishing worker's span", async () => {
    const harness = installTestSpanHarness("node");
    try {
      const bus = new EventBus();
      const { server } = makeServer({ eventBus: bus });
      const { worker, engine } = mainWithPooledWorker("routine_action");
      engine.setWorkerRpcServer(server);
      let routineRun: Promise<unknown> | undefined;
      bus.subscribe(() => {
        routineRun = engine.run("routine_action", {}, { rootExecutionId: "fresh-root" });
      });
      const { forkContext, workerSpan, traceCarrier } = forkAndWorkerSpans();

      engine.startWorkerWarmPool();
      context.with(forkContext, () => {
        worker.emit("message", {
          type: "rpc_request",
          reqId: "publish-traced",
          method: "events.publish",
          params: { name: "github.pull_request", source: "connector", payload: {} },
          traceCarrier,
        });
      });
      await rs.waitFor(() =>
        expect(worker.sent.some((message) => message.reqId === "publish-traced")).toBe(true),
      );
      await rs.waitFor(() => expect(routineRun).toBeDefined());
      await routineRun;
      await engine.stopWorkerWarmPool();

      const actionSpan = (await harness.finishedSpans()).find(
        (span) => span.name === "action:routine_action",
      );
      expect(actionSpan?.spanContext().traceId).toBe(workerSpan.traceId);
      expect(actionSpan?.parentSpanContext?.spanId).toBe(workerSpan.spanId);
    } finally {
      await harness.shutdown();
    }
  });

  it("parents a detached root's action span to the dispatching worker's span", async () => {
    const harness = installTestSpanHarness("node");
    try {
      const { worker, engine } = mainWithPooledWorker("detached_action");
      const coordinator = new ActionWorkerCoordinator(engine);
      engine.setAgentSessionBridge({
        attach: (rpc, child) => registerActionSubprocessHost(rpc, coordinator, child),
      });
      const { forkContext, workerSpan, traceCarrier } = forkAndWorkerSpans();
      const payload: ActionWorkerPayload = {
        actionName: "detached_action",
        args: {},
        context: {
          actionName: "detached_action",
          executionId: "detached-root",
          rootExecutionId: "detached-root",
        },
      };

      engine.startWorkerWarmPool();
      context.with(forkContext, () => {
        worker.emit("message", {
          type: "rpc_request",
          reqId: "dispatch-traced",
          method: ACTION_ROOT_DISPATCH_METHOD,
          params: { payload },
          traceCarrier,
        });
      });
      await rs.waitFor(() =>
        expect(worker.sent.find((message) => message.reqId === "dispatch-traced")).toMatchObject({
          result: { executionId: "detached-root" },
        }),
      );
      let actionSpan: Awaited<ReturnType<SpanHarness["finishedSpans"]>>[number] | undefined;
      await rs.waitFor(async () => {
        actionSpan = (await harness.finishedSpans()).find(
          (span) => span.name === "action:detached_action",
        );
        expect(actionSpan).toBeDefined();
      });
      await engine.stopWorkerWarmPool();

      expect(actionSpan?.spanContext().traceId).toBe(workerSpan.traceId);
      expect(actionSpan?.parentSpanContext?.spanId).toBe(workerSpan.spanId);
    } finally {
      await harness.shutdown();
    }
  });
});

describe("WorkerRpcServer event discovery", () => {
  it("registers an event type on publish and surfaces it via events.searchCatalog", async () => {
    const bus = new EventBus();
    const catalog = new EventCatalog();
    const { server } = makeServer({ eventBus: bus, eventCatalog: catalog });
    const fake = connect(server);

    const empty = await rpc(fake, "events.searchCatalog", { query: "gmail" });
    expect(empty.result).toEqual({ entries: [], total: 0 });

    const publish = await rpc(fake, "events.publish", {
      name: "provider:event:gmail.gmail_new_gmail_message",
      source: "connector",
      payload: { from: { email: "dana@example.com" } },
    });
    expect(publish.result).toEqual({ accepted: true });

    // The published payload's inferred JSON Schema rides back through the
    // catalog so a consumer can see which fields a routine trigger.filter
    // could match — including nested ones (filter fields are dot-paths).
    const found = await rpc(fake, "events.searchCatalog", { query: "gmail", limit: 5 });
    expect(found.result).toEqual({
      entries: [
        {
          eventType: "provider:event:gmail.gmail_new_gmail_message",
          appId: "connector",
          payloadSchema: {
            type: "object",
            properties: {
              from: { type: "object", properties: { email: { type: "string" } } },
            },
          },
          schemaOrigin: "observed",
        },
      ],
      total: 1,
    });
  });

  it("passes events.searchCatalog's match through to the event service", async () => {
    const eventService = new EventService(new EventBus(), new EventCatalog());
    const search = rs
      .spyOn(eventService, "search")
      .mockResolvedValue({ entries: [], total: 0, matchError: "not connected" });
    const { server } = makeServer({ eventService });
    const fake = connect(server);

    const response = await rpc(fake, "events.searchCatalog", {
      query: "github",
      match: { "repository.full_name": "acme/widgets" },
    });

    expect(search).toHaveBeenCalledWith("github", 10, {
      match: { "repository.full_name": "acme/widgets" },
    });
    expect(response.result).toEqual({ entries: [], total: 0, matchError: "not connected" });
  });

  it("rejects events.searchCatalog with a non-positive limit", async () => {
    const catalog = new EventCatalog();
    const { server } = makeServer({ eventBus: new EventBus(), eventCatalog: catalog });
    const fake = connect(server);

    const response = await rpc(fake, "events.searchCatalog", { query: "x", limit: 0 });

    expect(response.result).toBeUndefined();
    expect(response.error).toContain("events.searchCatalog: invalid params");
  });

  it("does not fail a publish when a colliding event type is already owned by another app", async () => {
    const bus = new EventBus();
    const catalog = new EventCatalog();
    catalog.register({ eventType: "order.created", appId: "shop" });
    let published = 0;
    bus.subscribe(() => published++);
    const { server } = makeServer({ eventBus: bus, eventCatalog: catalog });
    const fake = connect(server);

    // A different source claims the same type — registration is skipped, but the
    // event still publishes (publishing must never break on catalog drift).
    const response = await rpc(fake, "events.publish", {
      name: "order.created",
      source: "other-app",
      payload: {},
    });

    expect(response.result).toEqual({ accepted: true });
    expect(published).toBe(1);
    expect(catalog.get("order.created")?.appId).toBe("shop");
  });
});

describe("notify.send dispatch", () => {
  it("dispatches notify.send to the notify service and echoes the SendOutcome", async () => {
    const send = rs.fn(async () => ({ kind: "ok", attempted: 1, sent: 1, failed: 0 }));
    const { server } = makeServer({ notify: { send } });
    const fake = connect(server);

    const response = await rpc(fake, "notify.send", {});

    expect(send).toHaveBeenCalledOnce();
    expect(response.error).toBeUndefined();
    expect(response.result).toEqual({ kind: "ok", attempted: 1, sent: 1, failed: 0 });
  });

  it.each([
    ["a custom body", { body: "Build failed" }, { body: "Build failed" }],
    ["an empty-string body", { body: "" }, { body: "" }],
    ["no body ({})", {}, undefined],
  ])("parses %s and forwards it to notify.send", async (_label, params, expectedArg) => {
    const send = rs.fn(async () => ({ kind: "ok", attempted: 1, sent: 1, failed: 0 }));
    const { server } = makeServer({ notify: { send } });
    const fake = connect(server);

    const response = await rpc(fake, "notify.send", params);

    expect(response.error).toBeUndefined();
    expect(send).toHaveBeenCalledWith(expectedArg);
  });

  it("rings the visitor who acted in a shared chat, never the chat's owner, over IPC", async () => {
    const send = rs.fn(async () => ({ kind: "ok", attempted: 1, sent: 1, failed: 0 }));
    const { server, services } = makeServer({ notify: { send } });
    // A shared chat, private to no one.
    const privateOwnerOf = rs.fn(async () => null);
    (services as unknown as { privateOwnerOf: unknown }).privateOwnerOf = privateOwnerOf;
    const worker = connect(server);
    const store = {
      actionName: "system:send_notification",
      executionId: "execution-1",
      rootExecutionId: "execution-1",
      initiator: "agent",
      actor: { kind: "visitor", accountId: "acct-v", email: "v@example.com" } as const,
      channelContext: { channel: "webchat", threadId: "guardian-chat", channelUserId: "v" },
    };
    await actionExecutionContext.run(store, () => worker.call("notify.send", { body: "hi" }));
    expect(send).toHaveBeenCalledWith({ body: "hi", recipient: "acct-v" });
  });

  it("refuses a call over IPC from a shared chat with no one person, sending nothing", async () => {
    const send = rs.fn(async () => ({ kind: "ok", attempted: 1, sent: 1, failed: 0 }));
    const { server, services } = makeServer({ notify: { send } });
    (services as unknown as { privateOwnerOf: unknown }).privateOwnerOf = async () => null;
    const worker = connect(server);
    const store = {
      actionName: "system:send_notification",
      executionId: "execution-2",
      rootExecutionId: "execution-2",
      initiator: "agent",
      channelContext: { channel: "webchat", threadId: "shared-chat", channelUserId: "x" },
    };
    const result = await actionExecutionContext.run(store, () =>
      worker.call("notify.send", { body: "hi" }),
    );
    expect(result).toEqual({ kind: "recipient_unknown" });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a non-string body without calling the notify service", async () => {
    const send = rs.fn(async () => ({ kind: "ok", attempted: 1, sent: 1, failed: 0 }));
    const { server } = makeServer({ notify: { send } });
    const fake = connect(server);

    const response = await rpc(fake, "notify.send", { body: 123 });

    expect(response.error).toBeDefined();
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects an unknown extra param without calling the notify service (strict schema)", async () => {
    // The wire schema is strict: the sole caller is NotifyServiceProxy, which can
    // only emit {} or {body}, so an unknown key means a bug or a typo (e.g.
    // `bodu`) — surface it as an error rather than silently dropping it and
    // sending the default alert.
    const send = rs.fn(async () => ({ kind: "ok", attempted: 1, sent: 1, failed: 0 }));
    const { server } = makeServer({ notify: { send } });
    const fake = connect(server);

    const response = await rpc(fake, "notify.send", { body: "hi", title: "sneaky" });

    expect(response.error).toBeDefined();
    expect(send).not.toHaveBeenCalled();
  });

  // Cancellation terminates the action worker, but the already
  // dispatched main-side request may still complete. The engine must not retry
  // that ambiguous request, and the RPC server must drop its orphaned reply.
  it("completes an in-flight notify request once after ActionEngine cancellation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let completed = false;
    const send = rs.fn(async () => {
      await gate; // block until the test releases (i.e. past the disconnect)
      completed = true; // main-side work completes despite the worker being gone
      return { kind: "ok", attempted: 1, sent: 1, failed: 0 };
    });
    const { server } = makeServer({ notify: { send } });
    class NotifyWorker extends EventEmitter {
      pid: number | undefined = 789_012;
      connected = true;
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      sent: unknown[] = [];

      send(message: unknown, callback?: (error: Error | null) => void): boolean {
        this.sent.push(message);
        callback?.(null);
        if ((message as { actionName?: string }).actionName === "send_notification") {
          queueMicrotask(() => {
            this.emit("message", {
              type: "rpc_request",
              reqId: "notify-1",
              method: "notify.send",
              params: {},
            });
          });
        }
        return true;
      }
    }

    const worker = new NotifyWorker();
    const disconnected = rs.fn();
    const exited = rs.fn();
    worker.on("disconnect", disconnected);
    worker.on("exit", exited);
    const registry = new ActionRegistryImpl();
    registry.register(buildAction("send_notification"));
    const engine = new ActionEngine(registry, createActionEngineRepos(), {
      processRole: "main",
      workerWarmPoolSize: 0,
      actionWorkerFork: () => worker as unknown as ChildProcess,
    });
    engine.setWorkerRpcServer(server);
    const kill = rs.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === -789_012 && signal === "SIGTERM") {
        worker.connected = false;
        worker.signalCode = "SIGTERM";
        worker.pid = undefined;
        queueMicrotask(() => {
          worker.emit("disconnect");
          worker.emit("exit", null, "SIGTERM");
        });
      }
      return true;
    });

    try {
      const run = engine.run("send_notification", {}, { executionId: "notify-cancel-root" });
      await rs.waitFor(() => expect(send).toHaveBeenCalledOnce());

      await expect(engine.cancel("notify-cancel-root")).resolves.toBe(true);
      await expect(run).rejects.toMatchObject({ name: "ActionCancelledError" });

      release();
      await rs.waitFor(() => expect(completed).toBe(true));

      expect(kill).toHaveBeenCalledWith(-789_012, "SIGTERM");
      expect(disconnected).toHaveBeenCalledOnce();
      expect(exited).toHaveBeenCalledWith(null, "SIGTERM");
      expect(send).toHaveBeenCalledOnce();
      expect(
        worker.sent.filter((message) => (message as { type?: string }).type === "rpc_response"),
      ).toHaveLength(0);
    } finally {
      release();
      kill.mockRestore();
    }
  });
});
