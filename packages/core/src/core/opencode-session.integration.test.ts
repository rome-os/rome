import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect, rs } from "@rstest/core";
import {
  createManagedOpenCodeProvider,
  createModelResolver,
  createSessions,
  DrizzleSessionRepository,
  readAnswerShape,
  romeSessionTracing,
  TurnListeners,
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
import { createActionEngineRepos, createTestDb } from "../test/db.js";
import { createTestSystemPrompts } from "../test/system-prompts.js";
import { startAfter } from "../test/turn-handle.js";
import type { AgentEvent } from "../types.js";
import { romeToolPorts } from "./rome-tool-ports.js";

const entry = fileURLToPath(new URL("../../opencode-worker/worker.ts", import.meta.url));
const model = "google-ai-plan/gemini-4-neon";
const key = { agentName: "oc_fixture", channelThreadKey: "webchat:opencode-test" };
const selectionId = "opencode/google-ai-plan/gemini-4-neon";
const tool = "rome_skills_list_skills";

function reply(answer: string | null) {
  const delta = answer
    ? { content: answer }
    : {
        tool_calls: [
          {
            index: 0,
            id: "call_list",
            type: "function",
            function: { name: tool, arguments: "{}" },
          },
        ],
      };
  return (
    [{ role: "assistant", ...delta }, {}]
      .map(
        (delta, index) =>
          "data: " +
          JSON.stringify({
            id: "fixture",
            created: 1,
            model,
            object: "chat.completion.chunk",
            choices: [
              { index: 0, delta, finish_reason: index ? (answer ? "stop" : "tool_calls") : null },
            ],
            usage: index
              ? { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 }
              : undefined,
          }) +
          "\n\n",
      )
      .join("") + "data: [DONE]\n\n"
  );
}
async function collect(events: AsyncIterable<AgentEvent>) {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

it("runs an explicit model through Sessions, keeps the thread on disk and refuses an unavailable pin", async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-oc-session-"));
  const db = createTestDb();
  const repository = new DrizzleSessionRepository(db.db);
  const identity = { legacyBindings: createEmptyLegacyArtifactBindings() };
  const loader = new AgentLoader(identity);
  const controller = new AbortController();
  const alternate = "qwen/qwen3-32b";
  const ready = new Set([model, alternate]);
  let billingScope = "fixture";
  let skills = true;
  const managers: Sessions[] = [];
  let sessionId = "";
  let count = 0;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  let stopped = false;
  const permit = {};
  const provider = createManagedOpenCodeProvider({
    consumePermit: (value) => value === permit,
    root: join(root, "private"),
    entry,
    signal: controller.signal,
    allowed: (group, name) =>
      skills && group === "skills" && (name === "list_skills" || name.startsWith("fixture_")),
    route: (selected) =>
      !ready.has(selected)
        ? undefined
        : {
            model: selected,
            billingScope,
            async *stream(body, signal) {
              count++;
              expect(body.model).toBe(model);
              expect(body.tools?.map((t) => t.function.name)).toEqual([tool]);
              if (count === 3) {
                started();
                if (!signal.aborted)
                  await new Promise<void>((done) =>
                    signal.addEventListener("abort", () => done(), { once: true }),
                  );
                stopped = true;
                return;
              }
              if (count === 1) {
                const prompt = body.messages.at(-1)?.content;
                expect(prompt).toContain("list skills");
                expect(prompt).not.toContain("<thread_context>");
                expect(prompt).not.toContain(root);
                expect(prompt).not.toContain("private@example.invalid");
                expect(await repository.session(sessionId)).toMatchObject({
                  provider: "opencode",
                  model,
                  modelThreadId: expect.stringMatching(/^ses_/),
                });
                yield reply(null);
              } else {
                if (count === 2)
                  expect(body.messages.at(-1)).toMatchObject({
                    role: "tool",
                    tool_call_id: "call_list",
                  });
                else {
                  expect(JSON.stringify(body.messages)).not.toContain("must not reach the worker");
                  expect(body.messages).toContainEqual(
                    expect.objectContaining({ role: "assistant", content: "first answer" }),
                  );
                }
                yield reply(count === 2 ? "first answer" : "resumed answer");
              }
            },
          },
  });
  function manager() {
    const registry = new ActionRegistryImpl();
    const systemPrompts = createTestSystemPrompts();
    rs.spyOn(systemPrompts, "build").mockReturnValue("Fixture system");
    const sessions = createSessions(
      {
        agentLoader: loader,
        sessionRepository: repository,
        systemPrompts,
        modelResolver: createModelResolver({
          providers: [provider],
          accounts: { read: () => ({}), refresh: async () => true },
          openCodeModels: ready,
        }),
        turnHeaders: async () => "<connections>private@example.invalid</connections>",
        networkMcpServers: () => ({
          "cdp-local-chromium": { command: "npx", args: ["chrome-devtools-mcp"] },
        }),
        skillCatalog: new SkillLoader(identity),
        turnLifecycle: new TurnListeners(new AppTurnHooks()),
        readAnswerShape,
        sessionTracing: romeSessionTracing,
        turnUsage: new TurnUsageReporter(),
        folders: agentFolders(),
        log: createLogger("agent-session"),
        ...romeToolPorts({
          actionRegistry: registry,
          actionEngine: new ActionEngine(registry, createActionEngineRepos(db.db)),
        }),
      },
      { keepAliveAcrossTurns: true },
    );
    managers.push(sessions);
    return sessions;
  }
  try {
    await writeFile(
      join(root, key.agentName + ".yaml"),
      JSON.stringify({
        name: key.agentName,
        description: "Worker acceptance",
        networkDiscovery: true,
        reasoningEffort: "high",
        tier: "large",
        systemPromptPrefix: "Fixture",
        tools: [],
        permissionMode: "default",
      }),
    );
    await loader.loadAll(root);
    const first = manager();
    const session = await first.open(key, {
      workingDir: root,
      selectionId,
      threadContext: { channel: "webchat", threadId: "opencode-test" },
    });
    sessionId = session.sessionId;
    const states: string[] = [];
    const refused = session.submit(
      { prompt: "x".repeat(1_000_001), inputId: "oversized" },
      {
        onInputStatus: ({ state }) => {
          states.push(state);
        },
      },
    );
    const refusal = await collect((await refused.turn).events());
    expect(refusal.some((event) => event.type === "error")).toBe(true);
    await rs.waitFor(() => expect(states).toContain("failed"));
    expect(states).not.toContain("submitted");

    states.length = 0;
    const earlyStop = session.submit(
      { prompt: "never dispatch", inputId: "early" },
      {
        onInputStatus: async ({ state }) => {
          states.push(state);
          if (state === "submitted") await session.stop();
        },
      },
    );
    await collect((await earlyStop.turn).events());
    await rs.waitFor(() => expect(states).toEqual(["queued", "submitted", "failed"]));
    expect(count).toBe(0);
    const run = await startAfter(session, {
      openCodePermit: permit,
      prompt: "list skills",
      inputId: "one",
    });
    const events = await collect(run.events());
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.filter((e) => e.type === "result")).toMatchObject([{ content: "first answer" }]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_result", toolUseId: "call_list" }),
    );
    const saved = await repository.session(session.sessionId);
    expect(saved).toMatchObject({
      provider: "opencode",
      model,
      modelThreadId: expect.stringMatching(/^ses_/),
    });
    const sessionSystem = session.submit(
      { prompt: "system resume", inputId: "session-system" },
      { initiatedBy: "system" },
    );
    expect(
      (await collect((await sessionSystem.turn).events())).filter((e) => e.type === "error"),
    ).toHaveLength(1);
    expect(count).toBe(2);
    const stopping = await startAfter(session, {
      openCodePermit: permit,
      prompt: "stop",
      inputId: "cancel",
    });
    const drain = collect(stopping.events());
    await Promise.race([
      waiting,
      stopping.ended().then(() => {
        throw new Error("Turn ended before stream");
      }),
    ]);
    expect(await stopping.stop("user-stop")).toBe("requested");
    await drain;
    expect((await stopping.ended()).stoppedByRome).toBe(true);
    expect(stopped).toBe(true);
    let warm = session;
    for (const change of ["payer", "policy"]) {
      if (change === "payer") billingScope = "replacement";
      else skills = false;
      states.length = 0;
      const denied = warm.submit(
        { openCodePermit: permit, prompt: "must not reach the worker", inputId: change },
        {
          onInputStatus: ({ state }) => {
            states.push(state);
          },
        },
      );
      const errors = await collect((await denied.turn).events());
      expect(errors.filter((e) => e.type === "error")).toHaveLength(1);
      await rs.waitFor(() => expect(states).toEqual(["queued", "submitted", "failed"]));
      expect(count).toBe(3);
      await managers.pop()!.shutdown();
      billingScope = "fixture";
      skills = true;
      if (change === "payer") warm = await manager().open(key, { workingDir: root });
    }
    for (const size of [1, 129]) {
      const catalog = Array.from({ length: size }, (_, index) => ({
        name: "fixture_" + index,
        description: size === 1 ? "x".repeat(32_769) : "tool",
        inputSchema: { type: "object" },
      }));
      await expect(
        provider.openSession({
          config: { model, systemPrompt: "Fixture system", workingDir: root, builtinTools: [] },
          thread: { kind: "resume", modelThreadId: saved!.modelThreadId! },
          tools: {
            listTools: (group) => (group === "skills" ? catalog : []),
            callTool: async () => {
              throw new Error("unexpected tool call");
            },
          },
        }),
      ).rejects.toThrow("OpenCode session stopped unexpectedly. Start a new chat to continue.");
    }
    // The exact same native thread must not be reopened for another model
    // or payer. Neither refusal consumes the original thread's clean marker.
    const cold = manager();
    await expect(
      cold.open(key, { workingDir: root, selectionId: "opencode/qwen/qwen3-32b" }),
    ).rejects.toThrow("new chat");
    billingScope = "replacement";
    await expect(cold.open(key, { workingDir: root })).rejects.toThrow(
      "OpenCode session stopped unexpectedly. Start a new chat to continue.",
    );
    billingScope = "fixture";
    await expect(cold.open(key, { workingDir: root, reasoningEffort: "low" })).rejects.toThrow(
      "Unsupported OpenCode session",
    );
    expect(count).toBe(3);
    expect((await repository.session(session.sessionId))?.modelThreadId).toBe(saved?.modelThreadId);
    const resumed = await cold.open(key, { workingDir: root });
    expect(resumed.sessionId).toBe(session.sessionId);
    const resumedSystem = resumed.submit(
      { prompt: "system resume", inputId: "resumed-system" },
      { initiatedBy: "system" },
    );
    expect(
      (await collect((await resumedSystem.turn).events())).filter((e) => e.type === "error"),
    ).toHaveLength(1);
    expect(count).toBe(3);
    const second = await collect(
      (
        await startAfter(resumed, { openCodePermit: permit, prompt: "again", inputId: "two" })
      ).events(),
    );
    expect(second.filter((e) => e.type === "result")).toMatchObject([
      { content: "resumed answer" },
    ]);
    expect((await repository.session(session.sessionId))?.modelThreadId).toBe(saved?.modelThreadId);
    ready.delete(model); // Another approved route remains available.
    const blocked = await collect(
      (
        await startAfter(resumed, { openCodePermit: permit, prompt: "blocked", inputId: "three" })
      ).events(),
    );
    expect(blocked.filter((e) => e.type === "error")).toMatchObject([
      { code: "model_unavailable" },
    ]);
    expect(count).toBe(4);
  } finally {
    for (const manager of managers) await manager.shutdown();
    controller.abort();
    db.close();
    await rm(root, { recursive: true, force: true });
    rs.restoreAllMocks();
  }
}, 150000);
