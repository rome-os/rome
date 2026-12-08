import { romeToolPorts } from "./rome-tool-ports.js";
import { createLogger } from "../logger.js";
import { CodexAppServerManager, readAnswerShape, romeSessionTracing } from "../agent/index.js";
import { TurnUsageReporter } from "../app-host/turn-usage-reporter.js";
import { agentFolders } from "../paths.js";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { IpcRpc, createChildProcessTransport } from "../apps/actions/ipc.js";
import { AgentSessionBridge } from "./agent-session-bridge.js";
import { setImmediate as nextTick } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionEngine } from "../apps/actions/engine.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { DrizzleSessionRepository } from "../agent/index.js";
import { createTestDb, type TestDb, createActionEngineRepos } from "../test/db.js";
import type { ModelSession, ModelSessionEvent } from "../agent/index.js";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import type { AgentEvent } from "../types.js";
import { AgentLoader } from "../app-host/agent-loader.js";
import { TurnListeners } from "../agent/index.js";
import { AppTurnHooks } from "../app-host/app-turn-hooks.js";
import { createSessionFromRun, type ModelProvider } from "./agent-runner.js";
import { createSessions, type AgentSession, type Sessions } from "../agent/index.js";
import { createModelResolver } from "../agent/index.js";
import { createTestSystemPrompts } from "../test/system-prompts.js";
import { SkillLoader } from "../app-host/skill-loader.js";
import type { ModelAccountReports } from "../agent/index.js";
import { createEmptyLegacyArtifactBindings } from "../apps/artifact-id.js";
import { reportOf, fakeAccounts, loginsOn } from "../test/kit/model-accounts.js";
import { startAfter } from "../test/turn-handle.js";

const AGENT = "events_loop_agent";
const key = { agentName: AGENT, channelThreadKey: "webchat:events-loop-test" };

/** The turn's events, read to its end. */
async function collect(events: AsyncIterable<StreamAgentEvent>): Promise<StreamAgentEvent[]> {
  const seen: StreamAgentEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

describe("AgentSession events loop", () => {
  let directory: string;
  let testDb: TestDb;
  let manager: Sessions;
  let repository: DrizzleSessionRepository;
  let nextRun: () => AsyncIterable<AgentEvent | ModelSessionEvent>;
  let opened: ModelSession[];
  let openingGate: Promise<void> | undefined;
  let toolChats: (string | undefined)[];
  const onUserStop = rs.fn(async (_chat: string) => {});
  let closeCalls: number;
  let codexManager: CodexAppServerManager | undefined;
  // Whether the provider's event stream throws after its first event.
  let streamBreaks: boolean;
  const log = createLogger("agent-session");
  let state: ModelAccountReports;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "rome-agent-events-loop-"));
    await writeFile(
      join(directory, `${AGENT}.yaml`),
      JSON.stringify({
        name: AGENT,
        description: "Events loop fixture",
        provider: "openai",
        tier: "medium",
        systemPromptPrefix: "Complete the task.",
        tools: [],
        permissionMode: "default",
      }),
    );
    const artifactIdentity = { legacyBindings: createEmptyLegacyArtifactBindings() };
    const loader = new AgentLoader(artifactIdentity);
    await loader.loadAll(directory);
    testDb = createTestDb();
    repository = new DrizzleSessionRepository(testDb.db);
    opened = [];
    toolChats = [];
    openingGate = undefined;
    closeCalls = 0;
    onUserStop.mockReset();
    codexManager = undefined;
    streamBreaks = false;
    const provider: ModelProvider = {
      id: "openai",
      builtinTools: new Set<string>(),
      openSession: async (params) => {
        toolChats.push(params.config.env?.ROME_CHAT_ID);
        await openingGate;
        const bindingManager = codexManager;
        const thread = await bindingManager?.openThread(
          { model: params.config.model },
          {
            onNotification() {},
            onExit() {},
            async onDynamicToolCall() {
              return { success: false, contentItems: [] };
            },
          },
          params.thread.kind === "resume" ? params.thread.modelThreadId : undefined,
        );
        const session = createSessionFromRun("openai", () => nextRun(), params);
        if (thread) Object.defineProperty(session, "modelThreadId", { value: thread.threadId });
        const close = session.close.bind(session);
        session.close = async () => {
          closeCalls++;
          if (thread) await bindingManager!.unsubscribe(thread.threadId);
          await close();
        };
        if (streamBreaks) {
          const original = session.events;
          Object.defineProperty(session, "events", {
            value: {
              async *[Symbol.asyncIterator]() {
                for await (const event of original) {
                  yield event;
                  throw new Error("provider stream broke");
                }
              },
            },
          });
        }
        opened.push(session);
        return session;
      },
    };
    state = {
      openai: reportOf("available"),
      anthropic: reportOf("unauthorized"),
    };
    const actionRegistry = new ActionRegistryImpl();
    const systemPrompts = createTestSystemPrompts();
    rs.spyOn(systemPrompts, "build").mockReturnValue("Events loop test prompt");
    manager = createSessions(
      {
        agentLoader: loader,
        onUserStop,
        sessionRepository: repository,
        systemPrompts,
        modelResolver: createModelResolver({
          providers: [provider],
          accounts: fakeAccounts(() => state),
          codexLogins: { login: () => loginsOn(false).login() },
        }),
        networkMcpServers: () => ({}),
        skillCatalog: new SkillLoader(artifactIdentity),
        turnLifecycle: new TurnListeners(new AppTurnHooks()),
        readAnswerShape,
        folders: agentFolders(),
        log,
        turnMiddleware: { run: async (_ctx, terminal) => void (await terminal()) },
        sessionTracing: romeSessionTracing,
        turnUsage: new TurnUsageReporter({ usage: { recordTurn: () => undefined } }),
        ...romeToolPorts({
          actionRegistry,
          actionEngine: new ActionEngine(actionRegistry, createActionEngineRepos(testDb.db)),
          sessionTools: async () => [],
        }),
      },
      { keepAliveAcrossTurns: true },
    );
  });

  afterEach(async () => {
    await manager.shutdown();
    codexManager?.close();
    testDb.close();
    await rm(directory, { recursive: true, force: true });
    rs.restoreAllMocks();
  });

  it("reopens a warm provider thread when the next opener changes or clears its chat", async () => {
    for (const chat of ["first", "second", undefined]) {
      const session = await manager.open(key, { toolEnv: { ROME_CHAT_ID: chat } });
      session.release();
    }
    expect(toolChats).toEqual(["first", "second", undefined]);
  });

  it("waits for a running turn before opening its provider thread for a different chat", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    nextRun = async function* () {
      await gate;
      yield { type: "result", content: "finished in A" };
    };
    const a = await manager.open(key, { toolEnv: { ROME_CHAT_ID: "A" } });
    const active = await startAfter(a, { prompt: "first" });
    await rs.waitFor(() => expect(a.runningTurn?.id).toBe(active.id));
    const pending = manager.open(key, { toolEnv: { ROME_CHAT_ID: "B" } });
    try {
      await nextTick();
      expect(toolChats).toEqual(["A"]);
      expect(closeCalls).toBe(0);
      expect(a.runningTurn?.id).toBe(active.id);
    } finally {
      finish();
    }
    const events = await collect(active.events());
    expect(events).toContainEqual(
      expect.objectContaining({ type: "result", content: "finished in A" }),
    );
    const b = await pending;
    expect(b).not.toBe(a);
    expect(toolChats).toEqual(["A", "B"]);
    expect(closeCalls).toBe(1);
    b.release();
  });

  it("holds a different chat behind the first in-flight provider open and its lease", async () => {
    let finish!: () => void;
    openingGate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = manager.open(key, { toolEnv: { ROME_CHAT_ID: "A" } });
    await rs.waitFor(() => expect(toolChats).toEqual(["A"]));
    const second = manager.open(key, { toolEnv: { ROME_CHAT_ID: "B" } });
    try {
      await nextTick();
      expect(opened).toHaveLength(0);
      expect(toolChats).toEqual(["A"]);
    } finally {
      finish();
    }
    const a = await first;
    await nextTick();
    expect(closeCalls).toBe(0);
    expect(toolChats).toEqual(["A"]);
    a.release();
    const b = await second;
    expect(b).not.toBe(a);
    expect(toolChats).toEqual(["A", "B"]);
    expect(closeCalls).toBe(1);
    b.release();
  });

  it("stops the action chat registered for a worker's first summon", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    nextRun = async function* () {
      await gate;
      yield { type: "result", content: "done" };
    };
    const sent: unknown[] = [];
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send: (message: unknown) => sent.push(message),
    }) as unknown as ChildProcess;
    new AgentSessionBridge(manager).attach(
      new IpcRpc(createChildProcessTransport(child), "main"),
      child,
    );
    child.emit("message", {
      type: "rpc_request",
      method: "agent.session.runTurn",
      reqId: "summon",
      params: {
        key,
        input: { prompt: "look up the window" },
        actionContext: { actionName: "system:summon", executionId: "first" },
      },
    });
    const chat = `action:first:${AGENT}`;
    try {
      await rs.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            type: "rpc_response",
            reqId: "summon",
            result: expect.objectContaining({
              romeSession: { _romeSessionId: chat, _type: "action" },
            }),
          }),
        ),
      );
      await rs.waitFor(() => expect(manager.find(key)?.runningTurn).toBeDefined());
      expect(toolChats).toEqual([chat]);
      await manager.find(key)!.stop("user-stop");
      expect(onUserStop.mock.calls).toEqual([[chat]]);
    } finally {
      finish();
    }
  });

  it("only releases the live turn's tool chat on user stop, without waiting for devices", async () => {
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    onUserStop.mockImplementation(async () => gate);
    nextRun = async function* () {
      entered();
      await gate;
      yield { type: "result", content: "finished" };
    };
    const session = await manager.open(key, { toolEnv: { ROME_CHAT_ID: "member-chat" } });
    const active = await startAfter(session, { prompt: "first" });
    try {
      await started;
      const queued = await startAfter(session, { prompt: "second" });
      await queued.stop("user-stop");
      expect(onUserStop).not.toHaveBeenCalled();
      const interrupt = rs.spyOn(opened[0]!, "interrupt");
      await active.stop("user-stop");
      await active.stop("user-stop");
      expect(interrupt).toHaveBeenCalledWith("user-stop");
      expect(onUserStop.mock.calls).toEqual([["member-chat"]]);
    } finally {
      finish();
    }
    await active.ended();
    await active.stop("user-stop");
    expect(onUserStop).toHaveBeenCalledTimes(1);
  });

  it("keeps windows when the provider finishes and ignores stops without a chat", async () => {
    nextRun = async function* () {
      yield { type: "result", content: "done" };
    };
    const session = await manager.open(key, { toolEnv: { ROME_CHAT_ID: "A" } });
    await collect((await startAfter(session, { prompt: "hello" })).events());
    await session.stop("user-stop");
    expect(onUserStop).not.toHaveBeenCalled();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    nextRun = async function* () {
      await gate;
      yield { type: "result", content: "done" };
    };
    const manual = await manager.open(key, { toolEnv: { ROME_CHAT_ID: undefined } });
    const active = await startAfter(manual, { prompt: "hello" }, { romeSessionId: "trace-only" });
    try {
      await rs.waitFor(() => expect(manual.runningTurn?.id).toBe(active.id));
      await active.stop("user-stop");
      expect(onUserStop).not.toHaveBeenCalled();
    } finally {
      finish();
    }
    await active.ended();
  });

  it("closes the model session and ends the turn with the real error", async () => {
    streamBreaks = true;
    nextRun = async function* () {
      yield { type: "text", content: "partial answer" };
      // The provider has more to do; it stays running until it is closed.
      await new Promise<void>(() => undefined);
    };
    const session = await manager.open(key);
    const handle = await startAfter(session, { prompt: "hello" });
    const seen = await collect(handle.events());

    // The error is the turn's terminal; turn_end only brackets it.
    const errors = seen.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ error: expect.stringContaining("provider stream broke") });
    expect(seen.at(-1)?.type).toBe("turn_end");
    expect(closeCalls).toBe(1);
    expect(opened).toHaveLength(1);
  });

  it("keeps the turn going when recording the session's activity fails", async () => {
    const warn = rs.spyOn(log, "warn");
    const save = rs.spyOn(repository, "save").mockRejectedValue(new Error("database is locked"));
    nextRun = async function* () {
      yield { type: "text", content: "partial answer" };
      yield { type: "result", content: "the answer" };
    };
    const session = await manager.open(key);
    const seen = await collect((await startAfter(session, { prompt: "hello" })).events());

    expect(seen.map((event) => event.type)).not.toContain("error");
    expect(seen.filter((event) => event.type === "result")).toHaveLength(1);
    expect(seen.at(-1)?.type).toBe("turn_end");
    expect(save).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "failed to touch session",
      expect.objectContaining({ error: "database is locked" }),
    );
    expect(closeCalls).toBe(0);
  });

  it("closes the model session once when the session is closed on purpose", async () => {
    nextRun = async function* () {
      yield { type: "result", content: "done" };
    };
    const session = await manager.open(key);
    await collect((await startAfter(session, { prompt: "hello" })).events());
    expect(closeCalls).toBe(0);

    await session.close("user");
    expect(closeCalls).toBe(1);
  });

  it.each([
    false,
    true,
  ])("keeps the reopened session after child shutdown (Codex binding: %s)", async (sharedBinding) => {
    if (sharedBinding) {
      codexManager = new CodexAppServerManager({
        env: {},
        createClient: () => ({
          start() {},
          notify() {},
          close() {},
          async request(method, params) {
            if (method === "thread/start") return { thread: { id: "synthetic-thread" } };
            if (method === "thread/resume")
              return { thread: { id: (params as { threadId: string }).threadId } };
            return {};
          },
        }),
      });
    }
    nextRun = async function* () {
      yield { type: "result", content: "done" };
    };
    const parent = await manager.open(key);
    await collect((await startAfter(parent, { prompt: "hello" })).events());
    const children = (parent as unknown as { childManager: Sessions }).childManager;
    let finishShutdown!: () => void;
    const shutdownDone = new Promise<void>((resolve) => {
      finishShutdown = resolve;
    });
    const shutdown = rs.spyOn(children, "shutdown").mockImplementation(() => shutdownDone);
    const closing = parent.close("user");
    await expect.poll(() => shutdown.mock.calls.length).toBe(1);
    await expect.poll(() => parent.status).toBe("closed");
    let successor: AgentSession;
    try {
      successor = await manager.open(key);
    } finally {
      finishShutdown();
      await closing;
    }
    expect(successor.sessionId).toBe(parent.sessionId);
    // Losing the live entry tries to bind its still-owned provider thread again.
    const acquired = await manager.open(key);
    expect(acquired === successor).toBe(true);
    expect(manager.find(key) === successor).toBe(true);
    expect(opened).toHaveLength(2);
  });
});
