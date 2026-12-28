import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import {
  createModelResolver,
  createSessions,
  DrizzleSessionRepository,
  readAnswerShape,
  romeSessionTracing,
  TurnListeners,
  type ModelSession,
  type ModelSessionEvent,
  type Sessions,
} from "../agent/index.js";
import { AgentLoader } from "../app-host/agent-loader.js";
import { AppTurnHooks } from "../app-host/app-turn-hooks.js";
import { SkillLoader } from "../app-host/skill-loader.js";
import { TurnUsageReporter } from "../app-host/turn-usage-reporter.js";
import { ActionEngine } from "../apps/actions/engine.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { createEmptyLegacyArtifactBindings } from "../apps/artifact-id.js";
import { createLogger } from "../logger.js";
import { agentFolders } from "../paths.js";
import { createActionEngineRepos, createTestDb, type TestDb } from "../test/db.js";
import { fakeAccounts, loginsOn, reportOf } from "../test/kit/model-accounts.js";
import { createTestSystemPrompts } from "../test/system-prompts.js";
import { startAfter } from "../test/turn-handle.js";
import type { ModelProvider, ModelSessionParams } from "./agent-runner.js";
import { romeToolPorts } from "./rome-tool-ports.js";

const AGENT = "idle_agent";
const CHAT = "task-chat";
const key = { agentName: AGENT, channelThreadKey: `webchat:${CHAT}` };
const threadContext = {
  channel: "webchat",
  threadId: CHAT,
  threadType: "private" as const,
  romeSessionId: CHAT,
};
const START = new Date("2026-12-28T00:00:00Z").getTime();
const MINUTE = 60_000;

/** A provider session that answers each input and compacts when asked. */
interface FakeSession extends ModelSession {
  readonly params: ModelSessionParams;
}

describe("idle compaction", () => {
  let directory: string;
  let testDb: TestDb;
  let manager: Sessions;
  let repository: DrizzleSessionRepository;
  let opened: FakeSession[];
  /** What reached the providers, in order. */
  let calls: string[];
  let contextTokens: number;
  let promptCacheMinutes: number | undefined;
  /** Whether a compaction ends by itself, or runs until it is interrupted. */
  let compacts: boolean;
  let held: boolean;
  let isTask: boolean;
  let openaiState: ReturnType<typeof reportOf>;
  const log = createLogger("agent-session");

  function fakeSession(params: ModelSessionParams): FakeSession {
    const events: Array<ModelSessionEvent | null> = [];
    let wake: (() => void) | undefined;
    let compacting = false;
    const push = (event: ModelSessionEvent | null) => {
      events.push(event);
      wake?.();
    };
    const result = (usedTokens?: number) =>
      push({
        type: "result",
        content: "done",
        reasoningEffort: "medium",
        ...(usedTokens === undefined
          ? {}
          : {
              accounting: {
                provider: "openai",
                model: params.config.model,
                usage: {
                  inputTokens: 0,
                  outputTokens: 0,
                  cacheReadTokens: usedTokens,
                  cacheWriteTokens: 0,
                },
                context: { usedTokens, windowTokens: 1_000_000 },
              },
            }),
      });
    return {
      params,
      providerId: "openai",
      model: params.config.model,
      modelThreadId: "thread-1",
      loginKind: "subscription",
      get promptCacheMinutes() {
        return promptCacheMinutes;
      },
      events: (async function* () {
        for (;;) {
          while (events.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          const event = events.shift();
          if (!event) return;
          yield event;
        }
      })(),
      async sendUserInput(input) {
        calls.push(`turn:${input.text.split("\n").at(-1)}`);
        result(contextTokens);
      },
      async compact() {
        calls.push("compact");
        if (!compacts) {
          compacting = true;
          return;
        }
        push({ type: "model_context_compacted", beforeTokens: contextTokens });
        result(30_000);
      },
      async interrupt() {
        calls.push("interrupt");
        if (compacting) result();
        compacting = false;
      },
      async close() {
        push(null);
      },
    };
  }

  beforeEach(async () => {
    rs.useFakeTimers({ toFake: ["Date"], now: START });
    directory = await mkdtemp(join(tmpdir(), "rome-idle-compaction-"));
    await writeFile(
      join(directory, `${AGENT}.yaml`),
      JSON.stringify({
        name: AGENT,
        description: "Idle compaction fixture",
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
    calls = [];
    contextTokens = 250_000;
    promptCacheMinutes = 60;
    compacts = true;
    held = false;
    isTask = true;
    openaiState = reportOf("available");
    const provider: ModelProvider = {
      id: "openai",
      builtinTools: new Set<string>(),
      openSession: async (params) => {
        const session = fakeSession(params);
        opened.push(session);
        return session;
      },
    };
    const actionRegistry = new ActionRegistryImpl();
    const systemPrompts = createTestSystemPrompts();
    rs.spyOn(systemPrompts, "build").mockReturnValue("Idle compaction test prompt");
    manager = createSessions(
      {
        agentLoader: loader,
        sessionRepository: repository,
        systemPrompts,
        modelResolver: createModelResolver({
          providers: [provider],
          accounts: fakeAccounts(() => ({
            openai: openaiState,
            anthropic: reportOf("unauthorized"),
          })),
          codexLogins: { login: () => loginsOn(false).login() },
        }),
        networkMcpServers: () => ({}),
        skillCatalog: new SkillLoader(artifactIdentity),
        turnLifecycle: new TurnListeners(new AppTurnHooks()),
        readAnswerShape,
        folders: agentFolders(),
        log,
        sessionTracing: romeSessionTracing,
        turnUsage: new TurnUsageReporter(),
        heldMidTurn: async () => held,
        compactsWhenIdle: async () => isTask,
        ...romeToolPorts({
          actionRegistry,
          actionEngine: new ActionEngine(actionRegistry, createActionEngineRepos(testDb.db)),
        }),
      },
      { keepAliveAcrossTurns: true, idleTtlMs: 10 },
    );
  });

  afterEach(async () => {
    await manager.shutdown();
    testDb.close();
    await rm(directory, { recursive: true, force: true });
    rs.useRealTimers();
    rs.restoreAllMocks();
  });

  async function turn(prompt: string): Promise<StreamAgentEvent[]> {
    const session = await manager.open(key, { kind: "conversation", threadContext });
    const seen: StreamAgentEvent[] = [];
    for await (const event of (await startAfter(session, { prompt })).events()) seen.push(event);
    return seen;
  }

  /** Moves the clock, and lets a few sweeps of the session manager see it. */
  async function at(minutes: number): Promise<void> {
    rs.setSystemTime(START + minutes * MINUTE);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  const storedSession = () => repository.current(key.channelThreadKey, `core:${AGENT}`);

  /** One turn, and the idle session closed. */
  async function idleAfterTurn(): Promise<void> {
    await turn("first");
    await at(1);
    expect(manager.find(key)).toBeUndefined();
  }

  it("compacts a large thread shortly before its prompt cache goes", async () => {
    const info = rs.spyOn(log, "info");
    await idleAfterTurn();
    await at(53);
    expect(calls).toEqual(["turn:first"]);

    await at(55);
    await expect.poll(() => calls).toEqual(["turn:first", "compact"]);
    expect(opened[1]?.params.thread).toEqual({ kind: "resume", modelThreadId: "thread-1" });
    // The same prompt and tools, so the compaction reads the cached thread.
    expect(opened[1]?.params.config).toEqual(opened[0]?.params.config);
    expect(info).toHaveBeenCalledWith(
      "provider_session.compacted",
      expect.objectContaining({ beforeTokens: 250_000 }),
    );
    await expect.poll(async () => (await storedSession())?.contextTokens).toBe(30_000);

    // Once for an idle stretch, and never again on the short thread.
    await at(56);
    await at(115);
    expect(calls).toEqual(["turn:first", "compact"]);
  });

  it("leaves the session's last activity as the last turn left it", async () => {
    await idleAfterTurn();
    const before = (await storedSession())?.lastActiveAt;
    expect(before).toBeInstanceOf(Date);
    await at(55);
    await expect.poll(() => calls).toContain("compact");
    await at(57);
    expect((await storedSession())?.lastActiveAt).toEqual(before);
  });

  it("stops for a message, which runs at once on the thread", async () => {
    compacts = false;
    await idleAfterTurn();
    await at(55);
    await expect.poll(() => calls).toEqual(["turn:first", "compact"]);

    const seen = await turn("second");
    expect(calls).toEqual(["turn:first", "compact", "interrupt", "turn:second"]);
    expect(seen.filter((event) => event.type === "result")).toHaveLength(1);
    expect(seen.map((event) => event.type)).not.toContain("error");
  });

  it("counts the idle time from the chat's latest turn", async () => {
    await idleAfterTurn();
    await at(40);
    await turn("second");
    await at(55);
    expect(calls).toEqual(["turn:first", "turn:second"]);
    await at(95);
    await expect.poll(() => calls).toEqual(["turn:first", "turn:second", "compact"]);
  });

  it.each<[string, () => void]>([
    ["is small", () => (contextTokens = 199_999)],
    ["has no cache that lasts", () => (promptCacheMinutes = undefined)],
    ["is not a task chat's", () => (isTask = false)],
    ["waits for an approval", () => (held = true)],
  ])("leaves a thread that %s", async (_why, set) => {
    set();
    await idleAfterTurn();
    await at(55);
    expect(calls).toEqual(["turn:first"]);
    expect(opened).toHaveLength(1);
  });

  it("opens nothing when the chat's provider cannot run", async () => {
    await idleAfterTurn();
    openaiState = reportOf("unauthorized");
    await at(55);
    expect(opened).toHaveLength(1);
  });

  it("opens nothing once the cache is about to go", async () => {
    await idleAfterTurn();
    await at(60);
    expect(opened).toHaveLength(1);
  });
});
