import { romeToolPorts } from "./rome-tool-ports.js";
import { createLogger } from "../logger.js";
import { readAnswerShape, romeSessionTracing } from "../agent/index.js";
import { TurnUsageReporter } from "../app-host/turn-usage-reporter.js";
import { agentFolders } from "../paths.js";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionEngine } from "../apps/actions/engine.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { createTestDb, type TestDb, createActionEngineRepos } from "../test/db.js";
import type { AgentEvent } from "../types.js";
import { AgentLoader } from "../app-host/agent-loader.js";
import {
  TurnListeners,
  type AgentTurnFailedBeforeStart,
  type TurnLifecycle,
} from "../agent/index.js";
import { AppTurnHooks } from "../app-host/app-turn-hooks.js";
import {
  createSessionFromRun,
  type ModelProvider,
  type ModelRunParams,
  type ModelSessionParams,
  type ProviderId,
} from "./agent-runner.js";
import { createSessions, type Sessions } from "../agent/index.js";
import { createModelResolver } from "../agent/index.js";
import { createTestSystemPrompts } from "../test/system-prompts.js";
import { DrizzleSessionRepository, type SessionRepository } from "../agent/index.js";
import { SkillLoader } from "../app-host/skill-loader.js";
import {
  createEmptyLegacyArtifactBindings,
  type ArtifactIdentityContext,
} from "../apps/artifact-id.js";
import { reportOf, fakeAccounts, loginsOn, RESTRICTED_PLAN } from "../test/kit/model-accounts.js";
import { WebChatRepository } from "../webchat/repository.js";
import { platformPrompt } from "./turn-opening.js";
import { recentMessagesOf } from "./renewal-handoffs.js";
import { startAfter } from "../test/turn-handle.js";

const AGENT = "pinned_agent";
const MODEL = "gpt-5.3-codex-spark";
const baseConfig = {
  name: AGENT,
  description: "Model pin regression fixture",
  provider: "openai",
  modelId: MODEL,
  systemPromptPrefix: "Complete the task.",
  tools: [],
  permissionMode: "default",
};
const key = { agentName: AGENT, channelThreadKey: "webchat:model-pin-test" };

function createProvider(id: ProviderId, duringTurn?: () => void) {
  const calls: ModelRunParams[] = [];
  const openSession = rs.fn(async (params: ModelSessionParams) => {
    const session = createSessionFromRun(
      id,
      async function* (input): AsyncIterable<AgentEvent> {
        calls.push(input);
        duringTurn?.();
        yield { type: "result", content: "done" };
      },
      params,
    );
    return {
      ...session,
      modelThreadId: params.thread.kind === "resume" ? params.thread.modelThreadId : `native-${id}`,
    };
  });
  const provider: ModelProvider = {
    id,
    builtinTools: new Set<string>(),
    openSession,
  };
  return { provider, openSession, calls };
}

function healthyState() {
  return {
    openai: reportOf("available"),
    anthropic: reportOf("available"),
  };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const messages: AgentEvent[] = [];
  for await (const message of events) messages.push(message);
  return messages;
}

describe("agent model pins through Sessions", () => {
  let directory: string;
  let testDb: TestDb;
  let loader: AgentLoader;
  let sessionRepository: SessionRepository;
  let openai: ReturnType<typeof createProvider>;
  let anthropic: ReturnType<typeof createProvider>;
  let state: ReturnType<typeof healthyState>;
  const managers: Sessions[] = [];
  let artifactIdentity: ArtifactIdentityContext;

  async function writeConfig(overrides: Record<string, unknown> = {}): Promise<void> {
    const config = { ...baseConfig, ...overrides };
    // JSON is valid YAML. Keeping the serializer here avoids quoting model IDs by hand.
    await writeFile(join(directory, `${config.name}.yaml`), JSON.stringify(config));
    await loader.loadAll(directory);
  }

  function createManager(
    isSubagent = false,
    useRomeCredits: boolean | (() => boolean) = false,
    turnLifecycle: TurnLifecycle = new TurnListeners(new AppTurnHooks()),
    openCode?: ModelProvider,
    openCodeModels = new Set(["google/gemini-3.8-flash", "qwen/qwen3-32b"]),
  ): ReturnType<typeof createSessions> {
    const actionRegistry = new ActionRegistryImpl();
    const systemPrompts = createTestSystemPrompts();
    rs.spyOn(systemPrompts, "build").mockReturnValue("Model pin test prompt");
    const manager = createSessions(
      {
        agentLoader: loader,
        sessionRepository,
        systemPrompts,
        modelResolver: createModelResolver({
          providers: [openai.provider, anthropic.provider, ...(openCode ? [openCode] : [])],
          openCodeModels,
          accounts: fakeAccounts(() => state),
          codexLogins: {
            login: () =>
              loginsOn(
                typeof useRomeCredits === "function" ? useRomeCredits() : useRomeCredits,
              ).login(),
          },
        }),
        networkMcpServers: () => ({}),
        skillCatalog: new SkillLoader(artifactIdentity),
        turnLifecycle,
        readAnswerShape,
        sessionTracing: romeSessionTracing,
        turnUsage: new TurnUsageReporter(),
        folders: agentFolders(),
        log: createLogger("agent-session"),
        ...romeToolPorts({
          actionRegistry,
          actionEngine: new ActionEngine(actionRegistry, createActionEngineRepos(testDb.db)),
        }),
      },
      { keepAliveAcrossTurns: true, isSubagent },
    );
    managers.push(manager);
    return manager;
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "rome-agent-model-pin-"));
    testDb = createTestDb();
    artifactIdentity = { legacyBindings: createEmptyLegacyArtifactBindings() };
    loader = new AgentLoader(artifactIdentity);
    sessionRepository = new DrizzleSessionRepository(testDb.db);
    openai = createProvider("openai");
    anthropic = createProvider("anthropic");
    state = healthyState();
    await writeConfig();
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.shutdown();
    testDb?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    rs.restoreAllMocks();
  });

  it("loads a no-tier YAML pin and uses it on the first and later turns", async () => {
    expect(loader.find(AGENT)?.definition).toMatchObject({ providerId: "openai", modelId: MODEL });
    expect(loader.find(AGENT)?.definition.tier).toBeUndefined();
    const session = await createManager().open(key, { workingDir: directory });
    await collect((await startAfter(session, { prompt: "first" })).events());
    await collect((await startAfter(session, { prompt: "second" })).events());

    expect(openai.openSession).toHaveBeenCalledTimes(1);
    expect(openai.calls.map((call) => call.model)).toEqual([MODEL, MODEL]);
    expect(anthropic.openSession).not.toHaveBeenCalled();
    expect(await sessionRepository.session(session.sessionId)).toMatchObject({
      provider: "openai",
      model: MODEL,
      modelThreadId: "native-openai",
    });
  });

  it.each([
    "before",
    "after",
  ])("ignores an overload swap scheduled %s an OpenCode pick", async (when) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, { workingDir: directory });
    const schedule = () => session.selectModelForOneTurn?.("openai/gpt-6-luna");
    if (when === "before") schedule();
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    if (when === "after") schedule();
    await collect((await startAfter(session, { prompt: "test" })).events());
    expect(oc.calls).toHaveLength(1);
    expect(openai.calls).toHaveLength(0);
  });

  it.each([
    "before",
    "after",
  ])("discards a swap scheduled %s Gemini even when GPT is picked before the next turn", async (when) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, { workingDir: directory });
    const schedule = () => session.selectModelForOneTurn?.("anthropic/claude-sonnet-5-5");
    if (when === "before") schedule();
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    if (when === "after") schedule();
    manager.pickModel(key, "openai/gpt-6-luna");
    await collect((await startAfter(session, { prompt: "next" })).events());
    expect(openai.calls[0]?.model).toBe("gpt-6-luna");
    expect(anthropic.calls).toHaveLength(0);
    expect(oc.calls).toHaveLength(0);
  });

  it.each([
    null,
    "opencode/qwen/qwen3-32b",
  ] as const)("does not deliver to a still-ready model replaced during open by %s", async (replacement) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "openai/gpt-6-luna",
    });
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const open = oc.provider.openSession;
    oc.provider.openSession = async (params) => {
      const backend = await open(params);
      manager.pickModel(key, replacement);
      return backend;
    };
    const events = await collect((await startAfter(session, { prompt: "private" })).events());
    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", error: expect.stringContaining("model changed") }),
    );
    expect(oc.calls).toHaveLength(0);
    expect(openai.calls).toHaveLength(0);
  });

  it("refuses a warm fork checkpoint when readiness lapses", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const ready = new Set(["google/gemini-3.8-flash"]);
    const session = await createManager(false, false, undefined, oc.provider, ready).open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    const checkpoint = { provider: "opencode", modelThreadId: "native-opencode" };
    expect(await session.canForkAt?.(checkpoint)).toBe(true);
    ready.clear();
    await expect(session.canForkAt!(checkpoint)).rejects.toThrow("unavailable");
    expect(oc.calls).toHaveLength(0);
  });

  it.each([
    "turn",
    "fork",
  ])("refuses a %s if OpenCode readiness lapses during open", async (kind) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const model = "google/gemini-3.8-flash";
    const ready = new Set([model]);
    const manager = createManager(false, false, undefined, oc.provider, ready);
    const selectionId = "opencode/google/gemini-3.8-flash";
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: kind === "fork" ? selectionId : "openai/gpt-6-luna",
    });
    const open = oc.provider.openSession;
    const send = rs.fn();
    oc.provider.openSession = async (params) => {
      const backend = await open({ ...params, thread: { kind: "new" } });
      ready.clear();
      return {
        ...backend,
        async sendUserInput(input) {
          send();
          await backend.sendUserInput(input);
        },
      };
    };
    const statuses: string[] = [];
    if (kind === "turn") manager.pickModel(key, selectionId);
    const events = await collect(
      kind === "turn"
        ? (
            await session.submit(
              { inputId: "guard", prompt: "private" },
              {
                onInputStatus: (e) => {
                  statuses.push(e.state);
                },
              },
            ).turn
          ).events()
        : session.fork({
            prompt: "private fork",
            checkpoint: {
              providerId: "opencode",
              providerThreadId: "native-opencode",
              checkpointId: "checkpoint",
            },
          }),
    );
    expect(ready.size).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", error: expect.stringContaining("unavailable") }),
    );
    if (kind === "turn") expect(statuses.at(-1)).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
    expect(openai.calls).toHaveLength(0);
    expect(anthropic.calls).toHaveLength(0);
  });

  it("rejects a queued fork if another ready model shares the provider and thread", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const open = oc.provider.openSession;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = rs.fn();
    oc.provider.openSession = async (params) => {
      const model = await open(params);
      return {
        ...model,
        async sendUserInput(input) {
          running();
          await gate;
          await model.sendUserInput(input);
        },
      };
    };
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    const drain = collect((await startAfter(session, { prompt: "busy" })).events());
    await rs.waitFor(() => expect(running).toHaveBeenCalled());
    const fork = session
      .fork({
        prompt: "private fork",
        expectedOpenCodeRoute: "google/gemini-3.8-flash",
        checkpoint: {
          providerId: "opencode",
          providerThreadId: "native-opencode",
          checkpointId: "checkpoint",
        },
      })
      [Symbol.asyncIterator]();
    expect((await fork.next()).value?.type).toBe("turn_start");
    const result = fork.next();
    manager.pickModel(key, "opencode/qwen/qwen3-32b");
    release();
    await drain;
    expect((await result).value).toMatchObject({
      type: "error",
      error: expect.stringContaining("model changed"),
    });
    await fork.return?.();
    expect(oc.openSession).toHaveBeenCalledTimes(1);
    expect(oc.calls).toHaveLength(1);
  });

  it("refuses the original route if Auto wins while an OpenCode send opens", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    manager.pickModel(key, null);
    expect(() =>
      session.submit(
        { inputId: "durable", prompt: "private" },
        { expectedOpenCodeRoute: "google/gemini-3.8-flash" },
      ),
    ).toThrow("model changed");
    expect(() =>
      session.submit(
        { prompt: "platform message" },
        {
          initiatedBy: "user",
          priority: "after",
          expectedOpenCodeRoute: "google/gemini-3.8-flash",
        },
      ),
    ).toThrow("model changed");
    expect(oc.calls.length + openai.calls.length + anthropic.calls.length).toBe(0);
    session.release();
  });

  it("does not restore an OpenCode pin after choosing Auto during the first turn", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode", () => manager.pickModel(key, null));
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    await collect((await startAfter(session, { prompt: "first" })).events());
    expect(oc.calls).toHaveLength(1);
    expect((await sessionRepository.session(session.sessionId))?.model).toBeFalsy();
    await collect((await startAfter(session, { prompt: "next" })).events());
    expect(oc.calls).toHaveLength(1);
    expect(openai.calls.length + anthropic.calls.length).toBeGreaterThan(0);
  });

  it("keeps a pick while an acquisition waits for the previous session to close", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const first = await manager.open(key, { workingDir: directory });
    const closing = first.close("idle");
    const opening = manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    manager.pickModel(key, null);
    await closing;
    const second = await opening;
    await collect((await startAfter(second, { prompt: "next" })).events());
    expect(oc.calls).toHaveLength(0);
    expect(openai.calls.length + anthropic.calls.length).toBe(1);
  });

  it("forgetting the last OpenCode pin during GPT preserves the new GPT pin", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    openai = createProvider("openai", () => {
      manager.pickModel(key, null);
      void session.forgetModel?.("opencode");
    });
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    await collect((await startAfter(session, { prompt: "first" })).events());
    manager.pickModel(key, "openai/gpt-6-luna");
    await collect((await startAfter(session, { prompt: "next" })).events());
    expect((await sessionRepository.session(session.sessionId))?.model).toBe("gpt-6-luna");
  });

  it("clears the copied pin when Auto arrives before the OpenCode successor is stored", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const first = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    await collect((await startAfter(first, { prompt: "first" })).events());
    await first.close("idle");
    const original = oc.provider.openSession;
    oc.provider.openSession = async (params) => {
      manager.pickModel(key, null);
      return original(params);
    };
    const renewed = await manager.open(key, {
      workingDir: directory,
      resetPolicy: { mode: "idle", idleMinutes: 0 },
    });
    expect(renewed.sessionId).not.toBe(first.sessionId);
    expect(oc.openSession).toHaveBeenCalledTimes(2);
    renewed.release();
    await renewed.close("idle");
    expect((await sessionRepository.session(renewed.sessionId))?.model).toBeNull();
    const cold = await manager.open(key, { workingDir: directory });
    await collect((await startAfter(cold, { prompt: "cold" })).events());
    expect(oc.openSession).toHaveBeenCalledTimes(2);
    expect(openai.calls.length + anthropic.calls.length).toBe(1);
  });

  it("applies Auto while a cold OpenCode session is opening", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const original = oc.provider.openSession;
    oc.provider.openSession = async (params) => {
      manager.pickModel(key, null);
      return original(params);
    };
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    await collect((await startAfter(session, { prompt: "first" })).events());
    expect(oc.calls).toHaveLength(0);
    expect((await sessionRepository.session(session.sessionId))?.provider).not.toBe("opencode");
  });

  it("does not drop the pin when an ordinary send carries no selection", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode", () => session.selectModel(null));
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    await collect((await startAfter(session, { prompt: "first" })).events());
    expect((await sessionRepository.session(session.sessionId))?.model).toBe(
      "google/gemini-3.8-flash",
    );
  });

  it.each([
    "user",
    "system",
  ] as const)("keeps the original route for an ID-less platform input but not an approval (%s)", async (initiatedBy) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    let unblock!: () => void;
    const held = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const running = rs.fn();
    const open = oc.provider.openSession;
    oc.provider.openSession = async (params) => {
      const session = await open(params);
      return {
        ...session,
        async sendUserInput(input) {
          running();
          await held;
          await session.sendUserInput(input);
        },
      };
    };
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "opencode/google/gemini-3.8-flash",
    });
    const first = session.submit({ prompt: "first" }, { priority: "after" });
    const drain = collect((await first.turn).events());
    await rs.waitFor(() => expect(running).toHaveBeenCalled());
    const repo = new WebChatRepository(testDb.db);
    const chat = "connected-chat";
    await repo.createSession(chat, "Connected");
    await repo.addConversationMessage({
      sessionId: chat,
      role: "user",
      platformMessageId: "platform-id",
      content: JSON.stringify([{ type: "text", content: "next" }]),
    });
    const prompt = platformPrompt(
      { romeSessionId: chat, promptPersisted: true },
      "platform-id",
      null,
      undefined,
      repo,
    )!;
    const next = session.submit(
      { prompt: "next" },
      { priority: "after", initiatedBy, onPlatformInput: prompt.onPlatformInput },
    );
    await prompt.link((await next.turn).id);
    expect((await repo.getMessages(chat))[0]?.inputState).toBe("queued");
    manager.pickModel(key, "openai/gpt-6-luna");
    if (initiatedBy === "user") {
      await repo.recoverInterruptedInputs();
      expect((await repo.getMessages(chat))[0]?.inputState).toBe("cancelled");
      expect(recentMessagesOf(await repo.getMessages(chat))).toEqual([]);
    }
    unblock();
    await drain;
    const events = await collect((await next.turn).events());
    expect(events.some((e) => e.type === "error")).toBe(initiatedBy === "user");
    expect(openai.calls).toHaveLength(initiatedBy === "user" ? 0 : 1);
    const history = recentMessagesOf(await repo.getMessages(chat));
    expect(history.map((m) => m.text)).toEqual(initiatedBy === "user" ? [] : ["next"]);
  });

  it.each([
    "after",
    "continue",
  ] as const)("keeps an ID-less %s recovery off OpenCode through dispatch", async (priority) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "openai/gpt-6-luna",
    });
    const onRecoveryStart = rs.fn();
    const options = {
      priority,
      initiatedBy: "system",
      recoveringInput: true,
      onRecoveryStart,
    } as const;
    const recovery = session.submit({ prompt: "interrupted request" }, options);
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const events = await collect((await recovery.turn).events());
    expect(events.some((event) => event.type === "error")).toBe(true);
    expect(onRecoveryStart).not.toHaveBeenCalled();
    expect(() => session.submit({ prompt: "recovery after pick" }, options)).toThrow(
      "Cannot recover",
    );
    expect(oc.calls).toHaveLength(0);
  });

  it("waits for a Claude system turn when an urgent input selects OpenCode", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const oc = createProvider("opencode");
    const manager = createManager(false, false, undefined, oc.provider);
    const open = anthropic.provider.openSession;
    const interrupt = rs.fn(async () => {});
    const running = rs.fn();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    anthropic.provider.openSession = async (params) => {
      const model = await open(params);
      return {
        ...model,
        interrupt,
        async sendUserInput(input) {
          running();
          await gate;
          await model.sendUserInput(input);
        },
      };
    };
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "anthropic/claude-sonnet-5-5",
    });
    const first = session.submit(
      { prompt: "system" },
      { priority: "after", initiatedBy: "system" },
    );
    const done = collect((await first.turn).events());
    await rs.waitFor(() => expect(running).toHaveBeenCalled());
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const second = session.submit({ prompt: "urgent" }, { priority: "now" });
    expect(oc.calls).toHaveLength(0);
    finish();
    await done;
    await collect((await second.turn).events());
    expect(interrupt).not.toHaveBeenCalled();
    expect(oc.calls).toHaveLength(1);
  });

  it.each([
    "waiting",
    "beforeSend",
  ])("retires Claude's retained steer when refused at %s", async (stage) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const open = anthropic.provider.openSession;
    const retired = rs.fn();
    const steer = rs.fn(async () => "accepted" as const);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    anthropic.provider.openSession = async (params) => {
      if (retired.mock.calls.length) return open(params);
      const backend = createSessionFromRun(
        "anthropic",
        async function* () {
          await gate;
          yield { type: "input_status", inputId: "late", state: "queued" } as const;
          yield { type: "result", content: "done" } as const;
        },
        params,
      );
      return {
        ...backend,
        steerUserInput: steer,
        async sendUserInput(input) {
          void backend.sendUserInput(input);
        },
        async close() {
          retired();
          await backend.close();
        },
      };
    };
    const manager = createManager();
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "anthropic/claude-sonnet-5-5",
    });
    const first = session.submit({ prompt: "first" });
    const drained = collect((await first.turn).events());
    const states: string[] = [];
    const second = session.submit(
      { prompt: "second", inputId: "late" },
      {
        onInputStatus(e) {
          states.push(e.state);
          if (stage === "beforeSend" && e.state === "submitted" && states.includes("accepted"))
            manager.pickModel(key, "opencode/google/gemini-3.8-flash");
        },
      },
    );
    await rs.waitFor(() => expect(steer).toHaveBeenCalled());
    if (stage === "waiting") manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    finish();
    await drained;
    const events = await collect((await second.turn).events());
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(retired).toHaveBeenCalled();
    expect(states.at(-1)).toBe("unknown");
    manager.pickModel(key, "anthropic/claude-sonnet-5-5");
    await collect((await session.submit({ prompt: "third" }).turn).events());
    expect(anthropic.calls).toHaveLength(1);
    expect(anthropic.calls[0]?.prompt).toContain("third");
  });

  it.each([
    "lost",
    "acknowledged",
    "success",
  ])("distinguishes Claude acceptance from platform delivery: %s", async (outcome) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let sent: string | undefined;
    anthropic.provider.openSession = async (params) => {
      const backend = createSessionFromRun(
        "anthropic",
        async function* () {
          await gate;
          if (outcome === "acknowledged" && sent)
            yield { type: "input_status", inputId: sent, state: "consumed" } as const;
          if (outcome === "success") yield { type: "result", content: "ok" } as const;
          else yield { type: "error", error: "worker failed" } as const;
        },
        params,
      );
      return {
        ...backend,
        async sendUserInput(input) {
          sent = input.inputId;
          void backend.sendUserInput(input);
        },
      };
    };
    const session = await createManager().open(key, {
      workingDir: directory,
      selectionId: "anthropic/claude-sonnet-5-5",
    });
    const states: string[] = [];
    const link = platformPrompt(
      { romeSessionId: "chat", promptPersisted: true },
      "platform",
      null,
      undefined,
      {
        async assignConversationMessageTurn(_chat, _key, _turn, state) {
          if (state) states.push(state);
        },
      },
    )!;
    const turn = await startAfter(
      session,
      { prompt: "hi" },
      { onPlatformInput: link.onPlatformInput },
    );
    const drain = collect(turn.events());
    try {
      await rs.waitFor(() => expect(states).toEqual(["queued", "submitted", "accepted"]));
      expect(sent).toBe(turn.id);
    } finally {
      finish();
    }
    await drain;
    await rs.waitFor(() =>
      expect(states).toEqual([
        "queued",
        "submitted",
        "accepted",
        outcome === "lost" ? "unknown" : "consumed",
      ]),
    );
  });

  it("does not steer a newly selected unavailable OpenCode input into Claude", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const steer = rs.fn(async () => "accepted" as const);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = rs.fn();
    const original = anthropic.provider.openSession;
    anthropic.provider.openSession = async (params) => {
      const model = await original(params);
      return {
        ...model,
        steerUserInput: steer,
        async sendUserInput(input) {
          running();
          void gate.then(() => model.sendUserInput(input));
        },
      };
    };
    const manager = createManager();
    const session = await manager.open(key, {
      workingDir: directory,
      selectionId: "anthropic/claude-sonnet-5-5",
    });
    const first = session.submit({ prompt: "first" }, { priority: "next" });
    const firstEvents = collect((await first.turn).events());
    await rs.waitFor(() => expect(running).toHaveBeenCalled());
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const states: string[] = [];
    const second = session.submit(
      { prompt: "private second" },
      {
        priority: "next",
        onInputStatus: (e) => {
          states.push(e.state);
        },
      },
    );
    expect(second.landed).toBe("queued");
    manager.pickModel(key, "anthropic/claude-sonnet-5-5");
    session.submit({ prompt: "public third" }, { priority: "next" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    await firstEvents;
    const events = await collect((await second.turn).events());
    await rs.waitFor(() => expect(states.at(-1)).toBe("cancelled"));
    expect(JSON.stringify(steer.mock.calls)).not.toContain("private second");
    expect(anthropic.calls.every((call) => !call.prompt.includes("private second"))).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  it("pins a credit-funded session to the model ChatGPT would run", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    // No account authorized: Rome credits are the login, and serve the frontier models.
    state.openai = reportOf("unauthorized");
    state.anthropic = reportOf("unauthorized");
    let usingRomeCredits = true;
    const session = await createManager(false, () => usingRomeCredits).open(key, {
      workingDir: directory,
    });
    await collect((await startAfter(session, { prompt: "credits" })).events());
    expect(await sessionRepository.session(session.sessionId)).toMatchObject({
      provider: "openai",
      model: "gpt-6.3-astra",
    });

    // Connecting ChatGPT changes only the login: the pinned model keeps running.
    state.openai = reportOf("available");
    usingRomeCredits = false;
    await collect((await startAfter(session, { prompt: "guardian" })).events());

    expect(openai.calls.map((call) => call.model)).toEqual(["gpt-6.3-astra", "gpt-6.3-astra"]);
    expect(openai.openSession).toHaveBeenCalledTimes(1);
  });

  it("keeps a pinned Codex session running on credits once no AI account is logged in", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "small" });
    const firstManager = createManager();
    const first = await firstManager.open(key, { workingDir: directory });
    await collect((await startAfter(first, { prompt: "guardian" })).events());
    await firstManager.shutdown();

    // Credits run only while the guardian is logged in to no AI account.
    state.openai = reportOf("unauthorized");
    state.anthropic = reportOf("unauthorized");
    const resumed = await createManager(false, true).open(key, { workingDir: directory });
    await collect((await startAfter(resumed, { prompt: "credits" })).events());

    expect(openai.calls.map((call) => call.model)).toEqual(["gpt-6-luna", "gpt-6-luna"]);
  });

  it("moves a resumed session to the agent's new provider, and a new session too", async () => {
    const firstManager = createManager();
    const first = await firstManager.open(key, { workingDir: directory });
    await collect((await startAfter(first, { prompt: "establish pin" })).events());
    await firstManager.shutdown();

    await writeConfig({ provider: "anthropic", modelId: "future-model[1m]" });
    const secondManager = createManager();
    const resumed = await secondManager.open(key, { workingDir: directory });
    expect(resumed.sessionId).toBe(first.sessionId);
    await collect((await startAfter(resumed, { prompt: "resume" })).events());
    // The pin holds a model within one provider, never the session on another.
    expect(openai.calls.map((call) => call.model)).toEqual([MODEL]);
    expect(anthropic.calls.map((call) => call.model)).toEqual(["future-model[1m]"]);

    const fresh = await secondManager.open(
      { ...key, channelThreadKey: "webchat:new-model-pin-test" },
      { workingDir: directory },
    );
    await collect((await startAfter(fresh, { prompt: "new conversation" })).events());
    expect(anthropic.calls.map((call) => call.model)).toEqual([
      "future-model[1m]",
      "future-model[1m]",
    ]);
  });

  it("runs a guardian override, which a cold resume without the chat's saved pick leaves for the agent's model", async () => {
    const firstManager = createManager();
    const first = await firstManager.open(key, {
      workingDir: directory,
      selectionId: "anthropic/claude-sonnet-5-5",
    });
    await collect((await startAfter(first, { prompt: "use selected model" })).events());
    await firstManager.shutdown();

    const resumed = await createManager().resume(
      { id: first.sessionId, agent: key.agentName },
      { workingDir: directory },
    );
    await collect((await startAfter(resumed, { prompt: "continue" })).events());
    // The pick lives on the chat (webchat restores it); the pin does not carry
    // it to another provider than the agent's.
    expect(anthropic.calls.map((call) => call.model)).toEqual(["claude-sonnet-5-5"]);
    expect(openai.calls.map((call) => call.model)).toEqual([MODEL]);
  });

  it("fails closed on a disconnected pinned provider even when another provider is healthy", async () => {
    state.openai = reportOf("unauthorized");
    await expect(createManager().open(key, { workingDir: directory })).rejects.toMatchObject({
      code: "model_provider_unavailable",
      provider: "openai",
      reason: "not_logged_in",
    });
    expect(openai.openSession).not.toHaveBeenCalled();
    expect(anthropic.openSession).not.toHaveBeenCalled();
  });

  it("fails a later turn on quota exhaustion and recovers on the same model", async () => {
    const session = await createManager().open(key, { workingDir: directory });
    await collect((await startAfter(session, { prompt: "first" })).events());
    state.openai = reportOf("usage_limit_reached");
    const failed = await collect((await startAfter(session, { prompt: "blocked" })).events());
    expect(failed).toContainEqual(
      expect.objectContaining({
        type: "error",
        code: "model_provider_unavailable",
        provider: "openai",
        reason: "quota_exhausted",
      }),
    );
    expect(openai.calls).toHaveLength(1);
    expect(anthropic.openSession).not.toHaveBeenCalled();

    state.openai = reportOf("available");
    await collect((await startAfter(session, { prompt: "retry" })).events());
    expect(openai.calls.map((call) => call.model)).toEqual([MODEL, MODEL]);
  });

  it("runs only the guardian's turns past a usage limit the account cannot confirm", async () => {
    // A held limit with no usage read to confirm it, as when the token expired.
    state.openai = { ...reportOf("usage_limit_reached"), usageLimitUnconfirmed: true };
    // Opening runs no turn, so it gets past the limit.
    const session = await createManager().open(key, { workingDir: directory });

    const background = await collect(
      (await startAfter(session, { prompt: "routine" }, { initiatedBy: "system" })).events(),
    );
    expect(background).toContainEqual(
      expect.objectContaining({ type: "error", reason: "quota_exhausted" }),
    );
    expect(openai.calls).toHaveLength(0);

    await collect(
      (await startAfter(session, { prompt: "retry" }, { askedByGuardian: true })).events(),
    );
    // The first check ended with its turn, so the next one may run.
    await collect(
      (await startAfter(session, { prompt: "again" }, { askedByGuardian: true })).events(),
    );
    expect(openai.calls.map((call) => call.model)).toEqual([MODEL, MODEL]);
  });

  it("tells in-process listeners once of a later turn that fails before it starts", async () => {
    const lifecycle = new TurnListeners(new AppTurnHooks());
    const finished: string[] = [];
    const failedBeforeStart: AgentTurnFailedBeforeStart[] = [];
    lifecycle.listen({
      ended: (event) => finished.push(event.turn.turnId),
      couldNotStart: (event) => failedBeforeStart.push(event),
    });
    const session = await createManager(false, false, lifecycle).open(key, {
      workingDir: directory,
    });
    const first = await startAfter(session, { prompt: "first" });
    await collect(first.events());
    state.openai = reportOf("usage_limit_reached");
    const blocked = await startAfter(session, { prompt: "blocked" });
    await collect(blocked.events());

    expect(finished).toEqual([first.id]);
    expect(failedBeforeStart).toEqual([
      {
        turn: expect.objectContaining({ turnId: blocked.id }),
        error: expect.stringContaining("Selected model provider is unavailable"),
        // What the refusal said, so a dashboard chat can show its card.
        failure: expect.objectContaining({ code: "model_provider_unavailable" }),
      },
    ]);
  });

  it("enforces known model entitlements instead of substituting a tier model", async () => {
    await writeConfig({ modelId: "gpt-6-astra" });
    state.openai = reportOf("available", RESTRICTED_PLAN);
    await expect(createManager().open(key, { workingDir: directory })).rejects.toMatchObject({
      code: "model_unavailable",
      provider: "openai",
      reason: "model_access_denied",
    });
    expect(openai.openSession).not.toHaveBeenCalled();
    expect(anthropic.openSession).not.toHaveBeenCalled();
  });

  it("keeps a child's tier selection independent of a parent's pin on a shared thread", async () => {
    const parent = await createManager().open(key, { workingDir: directory });
    await collect((await startAfter(parent, { prompt: "parent" })).events());
    await writeConfig({ name: "worker", modelId: undefined, tier: "medium" });
    const child = await createManager(true).open(
      { ...key, agentName: "worker" },
      { workingDir: directory },
    );
    await collect((await startAfter(child, { prompt: "child" })).events());
    expect(child.sessionId).not.toBe(parent.sessionId);
    expect(openai.calls.map((call) => call.model)).toEqual([MODEL, "gpt-6.2-sol"]);
  });
});
