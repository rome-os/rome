import { sql } from "drizzle-orm";
import { TurnLinks } from "../sessions/turn-links.js";
import { platformPrompt } from "./turn-opening.js";
import { romeToolPorts } from "./rome-tool-ports.js";
import { ChatSessionSettings } from "../webchat/chat-session-settings.js";
import { createLogger } from "../logger.js";
import { ROME_AGENT_TRAITS } from "../concierge/agent-traits.js";
import { MODEL_SELECTIONS, readAnswerShape, romeSessionTracing } from "../agent/index.js";
import { TurnUsageReporter } from "../app-host/turn-usage-reporter.js";
import { agentFolders } from "../paths.js";
import { ConciergeService, type ConciergeDeps } from "../concierge/service.js";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionEngine } from "../apps/actions/engine.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { WebChatRepository } from "../webchat/repository.js";
import {
  createEmptyLegacyArtifactBindings,
  type ArtifactIdentityContext,
} from "../apps/artifact-id.js";
import { createActionEngineRepos, createTestDb, type TestDb } from "../test/db.js";
import type { ModelSessionEvent } from "../agent/index.js";
import type { AgentEvent } from "../types.js";
import { AgentLoader } from "../app-host/agent-loader.js";
import { TurnListeners } from "../agent/index.js";
import { AppTurnHooks } from "../app-host/app-turn-hooks.js";
import {
  AgentRunner,
  createSessionFromRun,
  type ModelProvider,
  type ModelRunParams,
  type ModelSessionParams,
  type ProviderId,
} from "./agent-runner.js";
import {
  createSessions,
  type AgentSession,
  type ModelResolver,
  type RenewalHandoffs,
  type Sessions,
} from "../agent/index.js";
import { createRenewalHandoffs } from "./renewal-handoffs.js";
import type { ModelSelectionId } from "../agent/index.js";
import { createModelResolver } from "../agent/index.js";
import { createTestSystemPrompts } from "../test/system-prompts.js";
import { DrizzleSessionRepository, type SessionRepository } from "../agent/index.js";
import { SkillLoader } from "../app-host/skill-loader.js";
import type { ThreadContext } from "./types.js";
import { ChatsWebChatRepository } from "../webchat/chats-webchat-repository.js";
import { reportOf, fakeAccounts, loginsOn } from "../test/kit/model-accounts.js";
import { startAfter } from "../test/turn-handle.js";

const AGENT = "continuation_agent";
const CHAT = "chat-continuation";
const key = { agentName: AGENT, channelThreadKey: `webchat:${CHAT}` };
const threadContext: ThreadContext = {
  channel: "webchat",
  threadId: CHAT,
  romeSessionId: CHAT,
  threadType: "private",
};
const START = Date.parse("2026-10-26T00:00:00Z");

function createProvider(id: ProviderId) {
  const calls: ModelRunParams[] = [];
  const opened: ModelSessionParams[] = [];
  /** How many of the next turns fail before reaching the thread. */
  const failing = { next: 0 };
  /** How many of the next turns answer only after `ms`. */
  const stalling = { next: 0, ms: 1_000 };
  /** Claude names a new thread only after its first assistant message. */
  const naming = { atOpen: true };
  /** A completed turn can leave no position to branch at. */
  const positions = { reported: true };
  /** The login turns run on. As on Codex, a thread stays on the one it started on. */
  const login = { current: "own" };
  const threadLogins = new Map<string, string>();
  const openSession = rs.fn(async (params: ModelSessionParams) => {
    opened.push(params);
    const session = createSessionFromRun(
      id,
      async function* (input): AsyncIterable<AgentEvent | ModelSessionEvent> {
        calls.push(input);
        if (stalling.next > 0) {
          stalling.next -= 1;
          await new Promise((resolve) => setTimeout(resolve, stalling.ms));
        }
        if (failing.next > 0) {
          failing.next -= 1;
          if (id === "openai") {
            yield { type: "model_turn_started", modelTurnId: `turn-${calls.length}` };
          }
          yield { type: "error", error: "quota exhausted" };
          return;
        }
        yield {
          type: "result",
          content: "done",
          ...(positions.reported
            ? {
                position: {
                  provider: id,
                  modelThreadId: `${id}-thread-1`,
                  checkpointId: `turn-${calls.length}`,
                },
              }
            : {}),
        };
      },
      params,
    );
    const modelThreadId =
      params.thread.kind === "resume"
        ? params.thread.modelThreadId
        : `${id}-thread-${opened.length}`;
    if (!threadLogins.has(modelThreadId)) threadLogins.set(modelThreadId, login.current);
    return {
      ...session,
      modelThreadId: naming.atOpen ? modelThreadId : undefined,
      get needsNewThread() {
        return threadLogins.get(modelThreadId) !== login.current;
      },
    };
  });
  const provider: ModelProvider = {
    id,
    builtinTools: new Set<string>(),
    openSession,
  };
  return { provider, openSession, calls, opened, failing, stalling, naming, positions, login };
}

function healthyState() {
  return {
    openai: reportOf("available"),
    anthropic: reportOf("available"),
  };
}

function continuationOf(prompt: string | undefined): string | null {
  return prompt?.match(/<continuation[\s\S]*?<\/continuation>/)?.[0] ?? null;
}

describe("continuation notice through Sessions", () => {
  let directory: string;
  let testDb: TestDb;
  let loader: AgentLoader;
  let sessionRepository: SessionRepository;
  let webchatRepo: WebChatRepository;
  let openai: ReturnType<typeof createProvider>;
  let anthropic: ReturnType<typeof createProvider>;
  let artifactIdentity: ArtifactIdentityContext;
  let now: number;
  const managers: Sessions[] = [];

  function at(seconds: number) {
    now = START + seconds * 1000;
    rs.setSystemTime(new Date(now));
  }

  function createManager(
    options: {
      state?: ReturnType<typeof healthyState>;
      handoffs?: (resolver: ModelResolver) => RenewalHandoffs;
      opencode?: ModelProvider;
      beforeModel?: () => void;
      terminal?: "result" | "error";
      openCodeModels?: ReadonlySet<string>;
      /** Codex runs on the Rome credits login, with ChatGPT the default. */
      creditsLogin?: boolean;
      defaultProvider?: () => "openai" | "anthropic";
      onRomeCredits?: () => boolean;
    } = {},
  ): ReturnType<typeof createSessions> {
    const actionRegistry = new ActionRegistryImpl();
    actionRegistry.register({
      config: {
        name: "system:fetch_channel_history",
        description: "Read a chat's history",
      },
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ status: "ok", data: {} }),
    } as never);
    const systemPrompts = createTestSystemPrompts();
    rs.spyOn(systemPrompts, "build").mockReturnValue("Continuation test prompt");
    const state = options.state ?? healthyState();
    const modelResolver = createModelResolver({
      providers: [
        openai.provider,
        anthropic.provider,
        ...(options.opencode ? [options.opencode] : []),
      ],
      openCodeModels: options.opencode
        ? (options.openCodeModels ?? new Set(["google/gemini-3.8-flash", "qwen/qwen3-32b"]))
        : undefined,
      accounts: fakeAccounts(() => state),
      codexLogins: loginsOn(options.creditsLogin === true),
      ...(options.defaultProvider
        ? { defaults: { ready: async () => {}, current: options.defaultProvider } }
        : options.creditsLogin
          ? { defaults: { ready: async () => {}, current: () => "openai" as const } }
          : {}),
    });
    const manager = createSessions(
      {
        ...(options.handoffs ? { handoffs: options.handoffs(modelResolver) } : {}),
        ...(options.onRomeCredits ? { onRomeCredits: options.onRomeCredits } : {}),
        agentLoader: loader,
        turnMiddleware:
          options.beforeModel || options.terminal
            ? {
                async run(turn, next) {
                  if (options.terminal) {
                    turn.emit(
                      options.terminal === "error"
                        ? { type: "error", error: "refused" }
                        : { type: "result", content: "handled" },
                    );
                    return;
                  }
                  options.beforeModel?.();
                  await next();
                },
              }
            : undefined,
        sessionRepository,
        sessionSettings: new ChatSessionSettings({ webchatRepo: webchatRepo }),
        systemPrompts,
        modelResolver,
        networkMcpServers: () => ({}),
        skillCatalog: new SkillLoader(artifactIdentity),
        turnLifecycle: new TurnListeners(new AppTurnHooks()),
        readAnswerShape,
        sessionTracing: romeSessionTracing,
        turnUsage: new TurnUsageReporter(),
        folders: agentFolders(),
        log: createLogger("agent-session"),
        ...romeToolPorts({
          webchatRepo,
          actionRegistry,
          actionEngine: new ActionEngine(actionRegistry, createActionEngineRepos(testDb.db)),
        }),
      },
      { keepAliveAcrossTurns: true },
    );
    managers.push(manager);
    return manager;
  }

  function acquire(manager: Sessions, selectionId?: ModelSelectionId | null) {
    return manager.open(key, {
      workingDir: directory,
      threadContext,
      ...(selectionId !== undefined ? { selectionId } : {}),
    });
  }

  /** One chat turn the way webchat runs it: the input row first, the reply
   *  row after the turn has ended. */
  async function chatTurn(session: AgentSession, text: string): Promise<void> {
    const inputId = randomUUID();
    await webchatRepo.recordUserInput(
      inputId,
      CHAT,
      JSON.stringify([{ type: "text", content: text }]),
    );
    at((now - START) / 1000 + 1);
    const handle = await startAfter(
      session,
      { prompt: text, inputId },
      { threadContext, romeSessionId: CHAT },
    );
    for await (const _event of handle.events()) {
      // drain
    }
    await webchatRepo.updateUserInput(CHAT, {
      type: "input_status",
      state: "consumed",
      inputId,
      turnId: handle.id,
    });
    at((now - START) / 1000 + 1);
    await webchatRepo.addMessage(
      randomUUID(),
      CHAT,
      "assistant",
      JSON.stringify([{ type: "text", content: `reply to ${text}` }]),
      handle.id,
    );
  }

  beforeEach(async () => {
    rs.useFakeTimers({ toFake: ["Date"] });
    at(0);
    directory = await mkdtemp(join(tmpdir(), "rome-continuation-"));
    testDb = createTestDb();
    artifactIdentity = { legacyBindings: createEmptyLegacyArtifactBindings() };
    loader = new AgentLoader(artifactIdentity, ROME_AGENT_TRAITS);
    sessionRepository = new DrizzleSessionRepository(testDb.db);
    webchatRepo = new ChatsWebChatRepository(testDb.db);
    await webchatRepo.createSession(CHAT, "Continuation");
    openai = createProvider("openai");
    anthropic = createProvider("anthropic");
    await writeFile(
      join(directory, `${AGENT}.yaml`),
      JSON.stringify({
        name: AGENT,
        description: "Continuation fixture",
        tier: "large",
        systemPromptPrefix: "Answer.",
        tools: [],
        actions: ["system:fetch_channel_history"],
        permissionMode: "default",
      }),
    );
    await loader.loadAll(directory);
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.shutdown();
    testDb?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    rs.useRealTimers();
    rs.restoreAllMocks();
  });

  it("moves an open chat to another provider and tells the new thread to read the earlier chat, once", async () => {
    const manager = createManager();
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "Should I get a pet? A cat, but I worry about allergies.");
    await chatTurn(session, "My locker code is 4417.");
    expect(continuationOf(anthropic.calls[1]?.prompt)).toBeNull();

    // The guardian picks a Codex model in the open chat: the same live session
    // takes it from its next turn.
    expect(await acquire(manager, "openai/gpt-6-luna")).toBe(session);
    await chatTurn(session, "Which animal was it, and what was my worry?");

    expect(openai.calls.map((call) => call.model)).toEqual(["gpt-6-luna"]);
    expect(openai.opened[0]?.thread).toEqual({ kind: "new" });
    const prompt = openai.calls[0]?.prompt ?? "";
    const notice = continuationOf(prompt);
    expect(notice).toContain('previous_model="claude-sonnet-5-5"');
    expect(notice).toContain("system:fetch_channel_history");
    // The thread context names the channel; the notice does not repeat it.
    expect(notice).not.toContain("webchat");
    expect(prompt).toContain("<thread_context>");
    expect(prompt.indexOf("<thread_context>")).toBeLessThan(prompt.indexOf("<continuation"));

    await chatTurn(session, "Thanks.");
    expect(continuationOf(openai.calls[1]?.prompt)).toBeNull();
    expect(openai.calls[1]?.prompt).not.toContain("<thread_context>");
    expect(await sessionRepository.session(session.sessionId)).toMatchObject({
      provider: "openai",
      model: "gpt-6-luna",
    });
  });

  /** Rome's handoff side over this chat's stored messages. */
  const handoffsOver =
    (executedActions?: string, timeoutMs = 5_000) =>
    (modelResolver: ModelResolver): RenewalHandoffs => {
      const handoffs = createRenewalHandoffs({
        timeoutMs,
        fallbackTimeoutMs: 5_000,
        modelResolver,
        page: async (chatId, limit, before) => {
          const page = await webchatRepo.getMessagesPage(chatId, {
            limit,
            before: before as never,
          });
          return { rows: page.rows, next: page.nextCursor };
        },
        openTasks: async () => null,
      });
      return executedActions === undefined
        ? handoffs
        : { ...handoffs, executedActions: async () => executedActions };
    };

  it("keeps a queued dashboard prompt out of GPT when Gemini readiness lapses before resolution", async () => {
    const oc = createProvider("opencode");
    const ready = new Set(["google/gemini-3.8-flash"]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    const open = oc.provider.openSession;
    oc.provider.openSession = async (params) => {
      const backend = await open(params);
      return {
        ...backend,
        async sendUserInput(input) {
          started();
          await gate;
          await backend.sendUserInput(input);
        },
      };
    };
    const manager = createManager({
      opencode: oc.provider,
      openCodeModels: ready,
      handoffs: handoffsOver(),
    });
    const session = await acquire(manager, "opencode/google/gemini-3.8-flash");
    const first = chatTurn(session, "keep this");
    await sending;
    const inputId = randomUUID();
    await webchatRepo.recordUserInput(
      inputId,
      CHAT,
      JSON.stringify([{ type: "text", content: "never forward" }]),
    );
    const receipt = session.submit(
      { prompt: "never forward", inputId },
      {
        threadContext,
        romeSessionId: CHAT,
        priority: "next",
        onInputStatus: async (event) => {
          await webchatRepo.updateUserInput(CHAT, event);
        },
      },
    );
    ready.clear();
    release();
    expect(receipt.landed).toBe("queued");
    await first;
    for await (const _ of (await receipt.turn).events()) {
      /* drain */
    }
    expect(oc.calls).toHaveLength(1);
    expect((await webchatRepo.getUserInput(CHAT, inputId))?.inputState).toBe("cancelled");
    await chatTurn(await acquire(manager, "openai/gpt-6-luna"), "continue");
    expect(openai.calls[0]?.prompt).toContain("keep this");
    expect(openai.calls[0]?.prompt).not.toContain("never forward");
  });

  it.each([
    false,
    true,
  ])("signals recovery only at dispatch after middleware (pick changes: %s)", async (change) => {
    const oc = createProvider("opencode");
    const started = rs.fn();
    const manager = createManager({
      opencode: oc.provider,
      beforeModel: () => {
        expect(started).not.toHaveBeenCalled();
        if (change) manager.pickModel(key, "opencode/google/gemini-3.8-flash");
      },
    });
    const session = await acquire(manager, "openai/gpt-6-luna");
    const receipt = session.submit(
      { prompt: "retry" },
      {
        priority: "continue",
        initiatedBy: "system",
        recoveringInput: true,
        onRecoveryStart: started,
      },
    );
    for await (const _ of (await receipt.turn).events()) {
      /* drain */
    }
    expect(started).toHaveBeenCalledTimes(change ? 0 : 1);
    expect(openai.calls).toHaveLength(change ? 0 : 1);
    expect(oc.calls).toHaveLength(0);
  });

  it.each([
    "result",
    "error",
  ] as const)("settles dashboard and platform prompts on middleware %s without dispatch", async (terminal) => {
    const oc = createProvider("opencode");
    const manager = createManager({ opencode: oc.provider, terminal });
    const session = await acquire(manager, "opencode/google/gemini-3.8-flash");
    const dashboard: string[] = [];
    const platform: string[] = [];
    const first = session.submit(
      { prompt: "dashboard", inputId: "one" },
      {
        onInputStatus(event) {
          dashboard.push(event.state);
        },
      },
    );
    for await (const _ of (await first.turn).events()) {
      /* drain */
    }
    const second = await startAfter(
      session,
      { prompt: "platform" },
      {
        onPlatformInput: async (_, state) => {
          if (state !== "ended") platform.push(state);
        },
      },
    );
    for await (const _ of second.events()) {
      /* drain */
    }
    const expected = terminal === "error" ? "cancelled" : "consumed";
    expect(dashboard.at(-1)).toBe(expected);
    expect(platform.at(-1)).toBe(expected);
    expect(oc.calls).toHaveLength(0);
  });

  it("cancels a dashboard prompt stopped while Gemini opens before switching to GPT", async () => {
    const oc = createProvider("opencode");
    const manager = createManager({ opencode: oc.provider, handoffs: handoffsOver() });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "keep this");
    const open = oc.provider.openSession;
    let stop!: () => Promise<unknown>;
    oc.provider.openSession = async (params) => {
      await stop();
      return open(params);
    };
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const inputId = randomUUID();
    await webchatRepo.recordUserInput(
      inputId,
      CHAT,
      JSON.stringify([{ type: "text", content: "stopped input" }]),
    );
    const receipt = session.submit(
      { prompt: "stopped input", inputId },
      {
        threadContext,
        romeSessionId: CHAT,
        onInputStatus: async (event) => {
          await webchatRepo.updateUserInput(CHAT, event);
        },
      },
    );
    stop = async () => (await receipt.turn).stop("user-stop");
    for await (const _ of (await receipt.turn).events()) {
      /* drain */
    }
    await rs.waitFor(async () =>
      expect((await webchatRepo.getUserInput(CHAT, inputId))?.inputState).toBe("cancelled"),
    );
    expect(oc.calls).toHaveLength(0);
    await chatTurn(await acquire(manager, "openai/gpt-6-luna"), "continue");
    expect(openai.calls[0]?.prompt).toContain("keep this");
    expect(openai.calls[0]?.prompt).not.toContain("stopped input");
  });

  it("excludes a dashboard prompt when a replaced OpenCode backend fails to open", async () => {
    const oc = createProvider("opencode");
    const manager = createManager({ opencode: oc.provider, handoffs: handoffsOver() });
    const session = await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "keep this");
    const open = oc.provider.openSession;
    oc.provider.openSession = async () => {
      oc.provider.openSession = open;
      manager.pickModel(key, "opencode/qwen/qwen3-32b");
      throw new Error("old model failed");
    };
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const inputId = randomUUID();
    await webchatRepo.recordUserInput(
      inputId,
      CHAT,
      JSON.stringify([{ type: "text", content: "never forward" }]),
    );
    const receipt = session.submit(
      { prompt: "never forward", inputId },
      {
        threadContext,
        romeSessionId: CHAT,
        onInputStatus: async (e) => {
          await webchatRepo.updateUserInput(CHAT, e);
        },
      },
    );
    for await (const _ of (await receipt.turn).events()) {
      /* drain */
    }
    expect((await webchatRepo.getUserInput(CHAT, inputId))?.inputState).toBe("cancelled");
    await chatTurn(await acquire(manager, "opencode/qwen/qwen3-32b"), "continue");
    expect(oc.calls[0]?.prompt).toContain("keep this");
    expect(oc.calls[0]?.prompt).not.toContain("never forward");
  });

  it("does not start a warm handoff after an OpenCode pick during replacement", async () => {
    const oc = createProvider("opencode");
    const fallback = rs.fn(async () => "unexpected");
    const manager = createManager({
      opencode: oc.provider,
      handoffs: (resolver) => ({ ...handoffsOver("- recorded action")(resolver), fallback }),
    });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    const open = openai.provider.openSession;
    openai.provider.openSession = async (params) => {
      session.selectModel("opencode/google/gemini-3.8-flash");
      await webchatRepo.recordUserInput(
        randomUUID(),
        CHAT,
        JSON.stringify([{ type: "text", content: "queued for a different provider" }]),
      );
      return open(params);
    };
    await chatTurn(await acquire(manager, "openai/gpt-6-luna"), "next");
    expect(anthropic.calls).toHaveLength(1);
    expect(openai.calls).toHaveLength(0);
    expect(oc.calls).toHaveLength(0);
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each([
    "live",
    "cold",
  ])("changes to and from OpenCode without a private turn on a different route (%s)", async (mode) => {
    const oc = createProvider("opencode");
    const fallback = rs.fn(async () => "unexpected");
    const fresh = () =>
      createManager({
        opencode: oc.provider,
        handoffs: (resolver) => ({ ...handoffsOver("- recorded action")(resolver), fallback }),
      });
    let manager = fresh();
    let session = await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "Remember the blue bike.");
    if (mode === "cold") {
      await manager.shutdown();
      managers.pop();
      manager = fresh();
    }
    session = await acquire(manager, "opencode/google/gemini-3.8-flash");
    await chatTurn(session, "Which bike?");
    expect(openai.calls).toHaveLength(1);
    expect(oc.calls[0]?.prompt).toContain("Remember the blue bike.");
    expect(oc.calls[0]?.prompt).toContain("- recorded action");
    if (mode === "cold") {
      await manager.shutdown();
      managers.pop();
      manager = fresh();
    }
    session = await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "Repeat the color.");
    expect(openai.calls.at(-1)?.prompt).toContain("Which bike?");
    expect(openai.calls).toHaveLength(2);
    expect(oc.calls).toHaveLength(1);
    expect(anthropic.calls).toHaveLength(0);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("omits a refused platform prompt from the replacement model's continuation", async () => {
    const oc = createProvider("opencode");
    const manager = createManager({ opencode: oc.provider, handoffs: handoffsOver() });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "already delivered");
    await webchatRepo.addMessage(
      "platform-key",
      CHAT,
      "user",
      JSON.stringify([{ type: "text", content: "refused platform text" }]),
    );
    const line = testDb.db.all<{ id: number }>(
      sql`SELECT id FROM chat_messages WHERE key = 'platform-key'`,
    )[0]!;
    const links = new TurnLinks(testDb.db);
    const prompt = platformPrompt(
      { romeSessionId: CHAT, promptPersisted: true },
      "platform-key",
      line.id,
      links,
      webchatRepo,
    )!;
    const receipt = session.submit(
      { prompt: "refused platform text" },
      {
        priority: "after",
        initiatedBy: "user",
        onPlatformInput: prompt.onPlatformInput,
        romeSessionId: CHAT,
        threadContext,
      },
    );
    manager.pickModel(key, "opencode/google/gemini-3.8-flash");
    const refused = await receipt.turn;
    for await (const _event of refused.events()) {
      // drain
    }
    await prompt.link(refused.id);
    expect(links.linkOf(CHAT, line.id)?.inputState).toBe("cancelled");
    await chatTurn(await acquire(manager, "opencode/google/gemini-3.8-flash"), "continue");
    expect(oc.calls[0]?.prompt).toContain("already delivered");
    expect(oc.calls[0]?.prompt).not.toContain("refused platform text");
    expect(anthropic.calls).toHaveLength(1);
  });

  it("has the old model write a handoff when the default moves off a provider that still runs", async () => {
    const manager = createManager({ handoffs: handoffsOver("- send_email(to: a@b.c)") });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "My locker code is 4417.");
    await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "What is my locker code?");

    // One private turn on the old thread, on the old model, asked for the note.
    const asked = anthropic.calls.at(-1);
    expect(asked?.prompt).toContain("<handoff_request>");
    expect(anthropic.opened.at(-1)?.thread).toEqual({
      kind: "resume",
      modelThreadId: "anthropic-thread-1",
    });
    const prompt = openai.calls[0]?.prompt ?? "";
    expect(prompt).toContain("<handoff>\ndone\n</handoff>");
    expect(prompt).toContain("My locker code is 4417.");
    expect(prompt).not.toContain("<executed_actions>");
  });

  it("carries what the latest turns did when the old provider cannot run any more", async () => {
    const state = healthyState();
    const manager = createManager({
      state,
      handoffs: handoffsOver("- send_email(to: a@b.c, subject: Rent)"),
    });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "Email the landlord about rent.");
    const anthropicCalls = anthropic.calls.length;
    state.anthropic = reportOf("usage_limit_reached");
    await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "Did that go out?");

    expect(anthropic.calls).toHaveLength(anthropicCalls);
    const prompt = openai.calls[0]?.prompt ?? "";
    expect(prompt).toContain("<executed_actions>\n- send_email(to: a@b.c, subject: Rent)");
    expect(prompt).toContain("Email the landlord about rent.");
    expect(prompt).not.toContain("<handoff>");
  });

  it("spends Rome credits only while every chat runs on them, whoever opens the session", async () => {
    const onCredits = { instance: false };
    const manager = createManager({
      state: { openai: reportOf("unauthorized"), anthropic: reportOf("unauthorized") },
      creditsLogin: true,
      onRomeCredits: () => onCredits.instance,
    });
    // ChatGPT is the default and logged out: the open refuses rather than spend credits.
    await expect(acquire(manager, "openai/gpt-6-luna")).rejects.toThrow(
      /not signed in|unavailable/i,
    );
    // Credits made the instance's choice, the same open runs, with no flag from the opener.
    onCredits.instance = true;
    const session = await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "Hello on credits.");
    expect(openai.calls.at(-1)?.prompt).toContain("Hello on credits.");
  });

  it("carries what the latest turns did when the old model's handoff fails", async () => {
    const manager = createManager({
      handoffs: (resolver) => ({
        ...handoffsOver("- send_email(to: a@b.c, subject: Rent)")(resolver),
        fallback: async () => {
          throw new Error("The fallback handoff timed out");
        },
      }),
    });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "Email the landlord about rent.");
    // The old provider still runs, but its private handoff turn fails.
    anthropic.failing.next = 1;
    await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "Did that go out?");

    const prompt = openai.calls[0]?.prompt ?? "";
    expect(anthropic.calls.at(-1)?.prompt).toContain("<handoff_request>");
    expect(prompt).toContain("<executed_actions>\n- send_email(to: a@b.c, subject: Rent)");
    expect(prompt).toContain("Email the landlord about rent.");
    expect(prompt).not.toContain("<handoff>");
  });

  it("moves on without the note when the old model does not write it in time", async () => {
    const manager = createManager({
      handoffs: (resolver) => ({
        ...handoffsOver("- send_email(to: a@b.c, subject: Rent)", 50)(resolver),
        fallback: async () => null,
      }),
    });
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "Email the landlord about rent.");
    // The old provider runs, but its handoff turn answers long after the deadline.
    anthropic.stalling.next = 1;
    anthropic.stalling.ms = 2_000;
    await acquire(manager, "openai/gpt-6-luna");
    // Date is faked here: the wall clock tells whether the switch waited.
    const started = performance.now();
    await chatTurn(session, "Did that go out?");

    expect(performance.now() - started).toBeLessThan(1_500);
    expect(anthropic.calls.at(-1)?.prompt).toContain("<handoff_request>");
    const prompt = openai.calls[0]?.prompt ?? "";
    // What the turns did, and the chat itself, stand in for the note.
    expect(prompt).not.toContain("<handoff>");
    expect(prompt).toContain("<executed_actions>\n- send_email(to: a@b.c, subject: Rent)");
    expect(prompt).toContain("Email the landlord about rent.");
  });

  it.each([
    ["Rome credits", "ChatGPT"],
    ["ChatGPT", "Rome credits"],
  ])("starts a new thread that carries the chat when an open chat moves from %s to %s", async (from, to) => {
    openai.login.current = from;
    const manager = createManager({ handoffs: handoffsOver("- send_email(to: a@b.c)") });
    const session = await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "My locker code is 4417.");
    const before = { provider: "openai", modelThreadId: "openai-thread-1" };
    expect(await session.canForkAt!(before)).toBe(true);

    openai.login.current = to;
    // Known before the next turn runs, so nobody starts a branch that fails.
    expect(await session.canForkAt!(before)).toBe(false);
    await chatTurn(session, "What is my locker code?");
    await chatTurn(session, "Thanks.");

    // No turn asked the old thread for a handoff, and nothing resumed it.
    expect(openai.opened.map((params) => params.thread)).toEqual([
      { kind: "new" },
      { kind: "new" },
    ]);
    expect(openai.calls).toHaveLength(3);
    const prompt = openai.calls[1]?.prompt ?? "";
    expect(prompt).toContain("<thread_context>");
    expect(continuationOf(prompt)).toContain("My locker code is 4417.");
    expect(continuationOf(prompt)).toContain("<executed_actions>\n- send_email(to: a@b.c)");
    expect(continuationOf(openai.calls[2]?.prompt)).toBeNull();
    expect(await session.canForkAt!(before)).toBe(false);
    expect(await session.canForkAt!({ ...before, modelThreadId: "openai-thread-2" })).toBe(true);
  });

  it("refuses to branch after picking another provider's model", async () => {
    const manager = createManager();
    const session = await acquire(manager, "openai/gpt-6-luna");
    await chatTurn(session, "first");
    const before = { provider: "openai", modelThreadId: "openai-thread-1" };
    expect(await session.canForkAt!(before)).toBe(true);

    session.selectModel("openai/gpt-6.1-sol");
    expect(await session.canForkAt!(before)).toBe(true);

    session.selectModel("anthropic/claude-sonnet-5-5");
    expect(await session.canForkAt!(before)).toBe(false);
    expect(anthropic.opened).toHaveLength(0);
  });

  it("refuses to branch when a pending default-provider switch moves the next turn", async () => {
    let currentDefault: "openai" | "anthropic" = "openai";
    const manager = createManager({ defaultProvider: () => currentDefault });
    const session = await acquire(manager);
    await chatTurn(session, "first");
    const before = { provider: "openai", modelThreadId: "openai-thread-1" };
    expect(await session.canForkAt!(before)).toBe(true);

    currentDefault = "anthropic";
    expect(await session.canForkAt!(before)).toBe(false);
    expect(anthropic.opened).toHaveLength(0);
  });

  it("starts a new thread on a cold open after a login change, and keeps it when its first turn fails", async () => {
    openai.login.current = "Rome credits";
    const handoffs = handoffsOver("- send_email(to: a@b.c)");
    const first = createManager({ handoffs });
    const session = await acquire(first, "openai/gpt-6-luna");
    await chatTurn(session, "My locker code is 4417.");
    await first.shutdown();

    openai.login.current = "ChatGPT";
    const second = createManager({ handoffs });
    const reopened = await acquire(second);
    expect(reopened.sessionId).toBe(session.sessionId);
    openai.failing.next = 1;
    await chatTurn(reopened, "What is my locker code?");
    expect(continuationOf(openai.calls[1]?.prompt)).toContain("My locker code is 4417.");
    const moved = openai.opened.length;
    expect(openai.opened.at(-1)?.thread).toEqual({ kind: "new" });
    expect(await sessionRepository.session(session.sessionId)).toMatchObject({
      modelThreadId: `openai-thread-${moved}`,
      model: "gpt-6-luna",
    });
    await second.shutdown();

    await chatTurn(await acquire(createManager({ handoffs })), "Again?");
    expect(openai.opened).toHaveLength(moved + 1);
    expect(openai.opened.at(-1)?.thread).toEqual({
      kind: "resume",
      modelThreadId: `openai-thread-${moved}`,
    });
  });

  it("has no position to branch at until a turn runs on the new provider's thread", async () => {
    const manager = createManager();
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    openai.naming.atOpen = false;
    await acquire(manager, "openai/gpt-6-luna");

    const events: AgentEvent[] = [];
    for await (const event of session.fork!({ prompt: "side question" })) {
      events.push(event);
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: "Cannot fork before a turn has left a checkpoint",
      }),
    );
  });

  it.each([
    ["failed", () => (anthropic.failing.next = 1)],
    ["left no position", () => (anthropic.positions.reported = false)],
  ])("never branches at an earlier turn when the latest one %s", async (_label, arrange) => {
    const manager = createManager();
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    arrange();
    await chatTurn(session, "second");

    const events: AgentEvent[] = [];
    for await (const event of session.fork!({ prompt: "side question" })) {
      events.push(event);
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: "Cannot fork before a turn has left a checkpoint",
      }),
    );
  });

  it("keeps the notice due until a turn on the new thread returns a result", async () => {
    const manager = createManager();
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    await acquire(manager, "openai/gpt-6-luna");
    openai.failing.next = 1;
    await chatTurn(session, "where were we?");
    await chatTurn(session, "where were we?");
    await chatTurn(session, "thanks");

    expect(continuationOf(openai.calls[0]?.prompt)).not.toBeNull();
    // The failed turn may never have reached the thread, so the retry carries it again.
    expect(continuationOf(openai.calls[1]?.prompt)).not.toBeNull();
    expect(continuationOf(openai.calls[2]?.prompt)).toBeNull();
  });

  it("continues the same provider's thread on another model without a notice", async () => {
    const manager = createManager();
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    await acquire(manager, "anthropic/claude-opus-5-5[1m]");
    await chatTurn(session, "second");

    expect(anthropic.calls.map((call) => call.model)).toEqual([
      "claude-sonnet-5-5",
      "claude-opus-5-5[1m]",
    ]);
    expect(anthropic.opened.map((params) => params.thread)).toEqual([
      { kind: "new" },
      { kind: "resume", modelThreadId: "anthropic-thread-1" },
    ]);
    expect(continuationOf(anthropic.calls[1]?.prompt)).toBeNull();
    expect(await sessionRepository.session(session.sessionId)).toMatchObject({
      model: "claude-opus-5-5[1m]",
    });
  });

  it("tells the new thread about the earlier chat when a cold open lands on another provider", async () => {
    const first = createManager();
    const session = await acquire(first, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    await first.shutdown();

    const resumed = await acquire(createManager(), "openai/gpt-6-luna");
    expect(resumed.sessionId).toBe(session.sessionId);
    await chatTurn(resumed, "second");
    const notice = continuationOf(openai.calls[0]?.prompt);
    expect(notice).toContain('previous_model="claude-sonnet-5-5"');
    expect(openai.calls[0]?.prompt).toContain("<thread_context>");
  });

  it("resumes its own thread on a cold open without a notice", async () => {
    const first = createManager();
    const session = await acquire(first, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    await first.shutdown();

    const resumed = await acquire(createManager(), "anthropic/claude-sonnet-5-5");
    await chatTurn(resumed, "second");
    expect(anthropic.opened[1]?.thread).toEqual({
      kind: "resume",
      modelThreadId: "anthropic-thread-1",
    });
    expect(continuationOf(anthropic.calls[1]?.prompt)).toBeNull();
    expect(anthropic.calls[1]?.prompt).not.toContain("<thread_context>");
  });

  it("starts a new generation (a reset) without a notice", async () => {
    const first = createManager();
    const session = await acquire(first, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    await first.shutdown();

    const retired = (await sessionRepository.current(key.channelThreadKey, `core:${AGENT}`))!;
    await sessionRepository.replace(retired, retired.replace());
    await chatTurn(await acquire(createManager(), "openai/gpt-6-luna"), "after reset");
    expect(continuationOf(openai.calls[0]?.prompt)).toBeNull();
  });

  it("does not repeat the notice when the first chat turn has no earlier thread", async () => {
    const session = await acquire(createManager(), "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    expect(continuationOf(anthropic.calls[0]?.prompt)).toBeNull();
  });

  it.each([
    [
      true,
      "anthropic/claude-opus-5-5[1m]",
      "openai/gpt-6.3-astra",
      "anthropic",
      "openai",
      "concierge",
    ],
    [
      true,
      "openai/gpt-6.1-sol",
      "anthropic/claude-opus-5-6[1m]",
      "openai",
      "anthropic",
      "concierge",
    ],
    // A topic chat is a Concierge chat like the main one.
    [
      true,
      "anthropic/claude-opus-5-5[1m]",
      "openai/gpt-6.3-astra",
      "anthropic",
      "openai",
      "topic-1",
    ],
    [false, "anthropic/claude-sonnet-5-5", "openai/gpt-6-luna", "anthropic", "openai", CHAT],
    [false, "openai/gpt-6-luna", "anthropic/claude-sonnet-5-5", "openai", "anthropic", CHAT],
  ] as const)("cold background resume concierge=%s %s to %s (%s to %s) in %s", async (concierge, from, to, source, target, chatId) => {
    const agentName = concierge ? "core:concierge" : AGENT;
    if (concierge) {
      await writeFile(
        join(directory, "concierge.yaml"),
        JSON.stringify({
          name: "concierge",
          description: "Fixture",
          tier: "medium",
          systemPromptPrefix: "Answer",
          tools: [],
          actions: ["system:fetch_channel_history"],
          permissionMode: "default",
        }),
      );
      await loader.loadAll(directory);
      await webchatRepo.createSession(
        chatId,
        "Concierge",
        undefined,
        undefined,
        null,
        undefined,
        agentName,
      );
    }
    const manager = createManager();
    const context = { ...threadContext, threadId: chatId, romeSessionId: chatId };
    const session = await manager.open(
      { agentName, channelThreadKey: `webchat:${chatId}` },
      { workingDir: directory, threadContext: context, selectionId: from },
    );
    for await (const _ of (
      await startAfter(
        session,
        { prompt: "first" },
        { threadContext: context, romeSessionId: chatId },
      )
    ).events()) {
    }
    if (concierge) {
      // Rome chose the model, so the chat follows the default to the other provider.
      await webchatRepo.updateSessionLargeModelSelection(chatId, from, "auto");
      const service = new ConciergeService({
        webchatRepo,
        sessionRepository,
        agentSessionManager: manager,
        accounts: fakeAccounts(healthyState),
        defaults: { current: () => target },
      } as unknown as ConciergeDeps);
      expect(await service.followDefault(chatId)).toEqual({ from: source, to: target });
    } else await webchatRepo.updateSessionLargeModelSelection(chatId, to, "owner");
    await manager.shutdown();
    const runner = new AgentRunner(createManager(), loader);
    for await (const _ of runner.run({
      agentName,
      sessionId: session.sessionId,
      prompt: "recover unfinished work",
      threadContext: context,
    })) {
    }
    // Both move: a model Rome chose follows the default, and an owner's pick is
    // the chat's exact selection, which outranks the session's pin on a cold resume.
    const calls = target === "openai" ? openai.calls : anthropic.calls;
    const prompt = calls.at(-1)?.prompt;
    expect(continuationOf(prompt)).toEqual(
      concierge ? expect.stringContaining("system:fetch_channel_history") : expect.any(String),
    );
    expect(await sessionRepository.session(session.sessionId)).toMatchObject({
      provider: target,
      model: MODEL_SELECTIONS[to].model,
    });
  });

  it("clears an open chat's selection with null and keeps it with undefined", async () => {
    const manager = createManager();
    const session = await acquire(manager, "anthropic/claude-sonnet-5-5");
    await chatTurn(session, "first");
    await acquire(manager);
    await chatTurn(session, "second");
    await acquire(manager, "openai/gpt-6-luna");
    await acquire(manager, null);
    await chatTurn(session, "third");

    // Null hands the session back to its pin, the model its last turn ran on.
    expect(anthropic.calls.map((call) => call.model)).toEqual([
      "claude-sonnet-5-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5-5",
    ]);
    expect(openai.calls).toHaveLength(0);
  });
});
