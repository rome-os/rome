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

function createProvider(id: ProviderId) {
  const calls: ModelRunParams[] = [];
  const openSession = rs.fn(async (params: ModelSessionParams) => {
    const session = createSessionFromRun(
      id,
      async function* (input): AsyncIterable<AgentEvent> {
        calls.push(input);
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
  let openCode: ReturnType<typeof createProvider> | undefined;
  let beforeTurn: (() => Promise<void>) | undefined;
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
  ): Sessions {
    const actionRegistry = new ActionRegistryImpl();
    const systemPrompts = createTestSystemPrompts();
    rs.spyOn(systemPrompts, "build").mockReturnValue("Model pin test prompt");
    const manager = createSessions(
      {
        agentLoader: loader,
        sessionRepository,
        systemPrompts,
        modelResolver: createModelResolver({
          providers: [
            openai.provider,
            anthropic.provider,
            ...(openCode ? [openCode.provider] : []),
          ],
          openCodeModels: new Set(["google-ai-plan/gemini-4-neon"]),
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
        turnActs: async () => beforeTurn?.(),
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
    openCode = undefined;
    beforeTurn = undefined;
    state = healthyState();
    await writeConfig();
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.shutdown();
    testDb?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    rs.restoreAllMocks();
  });

  it.each([
    "worker exit",
    "local refusal",
    "exit during setup",
    "exit after supersession",
    "submitted write failure",
    "stop during binding",
  ])("keeps an unsent first OpenCode input out of the next thread after %s", async (failure) => {
    await writeConfig({
      provider: undefined,
      modelId: undefined,
      tier: "large",
      reasoningEffort: "high",
    });
    const worker = createProvider("opencode");
    openCode = worker;
    const manager = createManager();
    const init = {
      workingDir: directory,
      selectionId: "opencode/google-ai-plan/gemini-4-neon" as const,
      threadContext: { channel: "webchat", threadId: "test" },
    };
    const session = await manager.open(key, init);
    const native = await worker.openSession.mock.results[0]!.value;
    const save = sessionRepository.save.bind(sessionRepository);
    let stopped = false;
    rs.spyOn(sessionRepository, "save").mockImplementation(async (row) => {
      await save(row);
      if (failure === "stop during binding" && row.modelThreadId && !stopped) {
        stopped = true;
        await session.stop();
      }
    });
    const exit = async () => {
      await native.close();
      await rs.waitFor(() => expect(session.status).toBe("closed"));
    };
    if (failure === "exit during setup") beforeTurn = exit;
    const states: string[] = [];
    const following: string[] = [];
    const receipt = session.submit(
      { prompt: "never sent", inputId: "one" },
      {
        onInputStatus: async ({ state }) => {
          states.push(state);
          if (state !== "submitted") return;
          if (failure === "local refusal")
            rs.spyOn(native, "sendUserInput").mockRejectedValueOnce(new Error("closed"));
          if (failure === "submitted write failure") throw new Error("status unavailable");
          if (failure === "exit after supersession") {
            session.submit(
              { prompt: "now", inputId: "next" },
              {
                priority: "now",
                onInputStatus: (event) => {
                  following.push(event.state);
                },
              },
            );
          }
          if (failure === "worker exit" || failure === "exit after supersession") await exit();
        },
      },
    );
    await collect((await receipt.turn).events());
    beforeTurn = undefined;
    const expected =
      failure === "exit during setup" ? ["queued", "failed"] : ["queued", "submitted", "failed"];
    await rs.waitFor(() => expect(states).toEqual(expected));
    if (failure === "exit after supersession") expect(following.at(-1)).toBe("cancelled");
    if (failure.includes("exit")) expect(session.status).toBe("closed");
    await manager.shutdown();
    expect(worker.calls).toHaveLength(0);
    expect((await sessionRepository.session(session.sessionId))?.modelThreadId).toBeNull();
    const cold = await createManager().open(key, init);
    await collect((await startAfter(cold, { prompt: "two" })).events());
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.prompt).toContain("<thread_context>");
    expect(worker.calls[0]?.prompt).not.toContain("never sent");
    expect(worker.calls[0]?.reasoningEffort).toBeUndefined();
  });

  it.each([
    "stop",
    "write failure",
    "supersede",
  ])("separates a now input from an OpenCode submission on %s", async (action) => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    const worker = createProvider("opencode");
    openCode = worker;
    const session = await createManager().open(key, {
      workingDir: directory,
      selectionId: "opencode/google-ai-plan/gemini-4-neon",
    });
    const states: string[] = [];
    let next: ReturnType<typeof session.submit> | undefined;
    const first = session.submit(
      { inputId: "one", prompt: "old request" },
      {
        onInputStatus: async ({ state }) => {
          states.push(state);
          if (state !== "submitted" || next) return;
          if (action === "stop") await session.stop();
          next = session.submit({ inputId: "two", prompt: "new request" }, { priority: "now" });
          if (action === "write failure") throw new Error("write rejected");
        },
      },
    );
    await collect((await first.turn).events());
    await collect((await next!.turn).events());
    expect(worker.calls).toHaveLength(1);
    expect(worker.calls[0]?.prompt).toContain("new request");
    if (action === "supersede") expect(worker.calls[0]?.prompt).toContain("old request");
    else {
      expect(worker.calls[0]?.prompt).not.toContain("old request");
      expect(states).toEqual(["queued", "submitted", "failed"]);
    }
  });

  it("queues a follow-up while the OpenCode worker is answering", async () => {
    await writeConfig({ provider: undefined, modelId: undefined, tier: "large" });
    openCode = createProvider("opencode");
    const session = await createManager().open(key, {
      workingDir: directory,
      selectionId: "opencode/google-ai-plan/gemini-4-neon",
    });
    const native = await openCode.openSession.mock.results[0]!.value;
    const send = rs.spyOn(native, "sendUserInput").mockResolvedValueOnce(undefined);
    const first = session.submit({ inputId: "one", prompt: "first" });
    await rs.waitFor(() => expect(send).toHaveBeenCalledOnce());
    const next = session.submit({ inputId: "two", prompt: "second" });
    expect(next.landed).toBe("queued");
    await native.close();
    await collect((await first.turn).events());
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
