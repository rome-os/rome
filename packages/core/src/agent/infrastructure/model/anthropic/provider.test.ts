import type { ModelSessionEvent } from "../../../domain/model-port.js";
import { beforeEach, describe, expect, it, rs } from "@rstest/core";
import * as claudeAgentSdkModule from "@anthropic-ai/claude-agent-sdk" with {
  rstest: "importActual",
};
import * as anthropicLoginModule from "./refused-credential.js" with { rstest: "importActual" };
import { AnthropicProvider } from "./provider.js";
import { testRomeTools, type TestRomeToolsOptions } from "../../../../test/tool-calls.js";
import type { RomeTools } from "../../../domain/rome-tools.js";
import type { AgentEvent } from "../../../../types.js";
import type {
  ModelSession,
  ModelSessionConfig,
  ModelSessionParams,
} from "../../../domain/model-port.js";
import { ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING } from "./anthropic-compatible-providers.js";

const { AbortError } = claudeAgentSdkModule;

const {
  queryMock,
  createSdkMcpServerMock,
  sdkToolMock,
  markAnthropicAuthRevokedMock,
  clearAnthropicAuthRevokedMock,
} = rs.hoisted(() => ({
  queryMock: rs.fn(),
  createSdkMcpServerMock: rs.fn((config: unknown) => config),
  sdkToolMock: rs.fn(
    (
      name: string,
      description: string,
      inputSchema: Record<string, unknown>,
      handler: (args: Record<string, unknown>) => Promise<unknown>,
    ) => ({
      name,
      description,
      inputSchema,
      handler,
    }),
  ),
  markAnthropicAuthRevokedMock: rs.fn(),
  clearAnthropicAuthRevokedMock: rs.fn(),
}));

rs.mock("@anthropic-ai/claude-agent-sdk", () => ({
  ...claudeAgentSdkModule,
  query: queryMock,
  createSdkMcpServer: createSdkMcpServerMock,
  tool: sdkToolMock,
}));

rs.mock("./refused-credential.js", () => ({
  ...anthropicLoginModule,
  markAnthropicAuthRevoked: markAnthropicAuthRevokedMock,
  clearAnthropicAuthRevoked: clearAnthropicAuthRevokedMock,
}));

// The send a canned turn answers. The SDK echoes a send's uuid on the first
// frame of the turn that answers it; a turn with no echo is one it started.
const SENT = "00000000-0000-4000-8000-0000000000aa";

// Mock SDK Query: yields the canned messages then ends. The provider's
// events generator reads from this; the consumer drains it once and we
// then close the session.
function mockQuery(messages: unknown[], contextUsage?: unknown) {
  const iter = {
    async *[Symbol.asyncIterator]() {
      for (const m of messages) yield m;
    },
    interrupt: rs.fn(async () => {}),
    close: rs.fn(),
    ...(contextUsage
      ? {
          getContextUsage: rs.fn(async () => contextUsage),
        }
      : {}),
  };
  queryMock.mockReturnValue(iter);
  return iter;
}

function mockThrowingQuery(error: unknown) {
  const iter = {
    async *[Symbol.asyncIterator]() {
      throw error;
    },
    interrupt: rs.fn(async () => {}),
    close: rs.fn(),
  };
  queryMock.mockReturnValue(iter);
  return iter;
}

/** The events of one turn; the session stream itself runs until `close()`. */
async function collectEvents(session: ModelSession): Promise<AgentEvent[]> {
  const messages: AgentEvent[] = [];
  for await (const msg of session.events) {
    // Strip non-deterministic timestamps so deep-equal stays stable, and the
    // applied effort, which has its own test.
    const stripped = { ...(msg as unknown as Record<string, unknown>) };
    delete stripped.startedAt;
    delete stripped.endedAt;
    delete stripped.reasoningEffort;
    messages.push(stripped as unknown as AgentEvent);
    if (msg.type === "result" || msg.type === "error") break;
  }
  return messages;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ParamOverrides = Partial<Omit<ModelSessionParams, "config" | "tools">> & {
  config?: Partial<ModelSessionConfig>;
  /** What the session's Rome tools are built from. */
  tools?: TestRomeToolsOptions;
};

function buildTools(overrides: TestRomeToolsOptions = {}): RomeTools {
  return testRomeTools({
    ...overrides,
  });
}

function buildParams(overrides: ParamOverrides = {}): ModelSessionParams {
  const { config, tools, ...rest } = overrides;
  return {
    config: { model: "claude-test", systemPrompt: "system", builtinTools: [], ...config },
    tools: buildTools(tools),
    thread: { kind: "new" },
    ...rest,
  };
}

function buildBranchParams(
  branch: { lifetime?: "ephemeral" | "kept"; checkpointId?: string } = {},
  overrides: ParamOverrides = {},
): ModelSessionParams {
  return buildParams({
    ...overrides,
    thread: {
      kind: "branch",
      at: {
        provider: "anthropic",
        modelThreadId: "source-thread",
        checkpointId: branch.checkpointId ?? "assistant-source",
      },
      lifetime: branch.lifetime ?? "ephemeral",
    },
  });
}

describe("AnthropicProvider", () => {
  it("adopts a late SDK-queued input exactly once and holds its turn until Rome opens one", async () => {
    const a = "00000000-0000-4000-8000-000000000001";
    const b = "00000000-0000-4000-8000-000000000002";
    const prompts: { uuid: string; priority: string; origin?: unknown }[] = [];
    queryMock.mockImplementation(({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        const inputs = prompt[Symbol.asyncIterator]();
        const first = (await inputs.next()).value;
        prompts.push(first);
        yield { ...first, isReplay: true };
        const second = (await inputs.next()).value;
        prompts.push(second);
        yield {
          type: "result",
          subtype: "success",
          result: "first",
          num_turns: 1,
          user_message_uuids: [a],
        };
        // The SDK starts the steer's own turn right after the result.
        yield { ...second, isReplay: true };
        yield {
          type: "result",
          subtype: "success",
          result: "second",
          num_turns: 1,
          user_message_uuids: [b],
        };
      },
      close: rs.fn(),
    }));
    const session = await new AnthropicProvider().openSession(buildParams());
    const events = session.events[Symbol.asyncIterator]();
    await session.sendUserInput({ text: "first", inputId: a });
    expect((await events.next()).value).toMatchObject({ inputId: a, state: "consumed" });
    expect(await session.steerUserInput!({ text: "second", inputId: b })).toBe("accepted");
    expect((await events.next()).value).toMatchObject({ inputId: b, state: "queued" });
    expect((await events.next()).value).toMatchObject({ type: "result", content: "first" });
    let delivered = false;
    const next = events.next().then((value) => {
      delivered = true;
      return value;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(delivered).toBe(false);
    await session.sendUserInput({ text: "second", inputId: b });
    expect((await next).value).toMatchObject({ inputId: b, state: "consumed" });
    expect(prompts.map((input) => input.origin)).toEqual([{ kind: "human" }, { kind: "human" }]);
    expect(prompts.map((input) => input.uuid)).toEqual([a, b]);
    expect(prompts.map((input) => input.priority)).toEqual(["next", "next"]);
    expect((await events.next()).value).toMatchObject({ type: "result", content: "second" });
    await session.close();
  });

  it("runs an input that names another effort at it, on the live query, and the next at the session's", async () => {
    const a = "00000000-0000-4000-8000-000000000001";
    const b = "00000000-0000-4000-8000-000000000002";
    const applied: unknown[] = [];
    queryMock.mockImplementation(({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        const inputs = prompt[Symbol.asyncIterator]();
        for (const [uuid, result] of [
          [a, "first"],
          [b, "second"],
        ] as const) {
          const input = (await inputs.next()).value;
          yield { ...input, isReplay: true };
          yield {
            type: "result",
            subtype: "success",
            result,
            num_turns: 1,
            user_message_uuids: [uuid],
          };
        }
      },
      applyFlagSettings: rs.fn(async (settings: unknown) => {
        applied.push(settings);
      }),
      close: rs.fn(),
    }));
    const session = await new AnthropicProvider().openSession(
      buildParams({ config: { reasoningEffort: "low" } }),
    );
    const events = session.events[Symbol.asyncIterator]();
    const resultOf = async () => {
      for (;;) {
        const next = (await events.next()).value as ModelSessionEvent;
        if (next.type === "result") return next;
      }
    };
    await session.sendUserInput({ text: "task events", inputId: a, reasoningEffort: "high" });
    // A steer that asks for another effort than the running turn's waits for a turn of its own.
    expect(
      await session.steerUserInput!({ text: "guardian", inputId: b, reasoningEffort: "low" }),
    ).toBe("deferred");
    expect(await resultOf()).toMatchObject({ content: "first", reasoningEffort: "high" });
    await session.sendUserInput({ text: "guardian", inputId: b });
    expect(await resultOf()).toMatchObject({ content: "second", reasoningEffort: "low" });
    expect(applied).toEqual([{ effortLevel: "high" }, { effortLevel: "low" }]);
    await session.close();
  });

  it("answers a turn's suggested next input, and null once the next input is sent", async () => {
    const a = "00000000-0000-4000-8000-000000000001";
    const b = "00000000-0000-4000-8000-000000000002";
    queryMock.mockImplementation(({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        const inputs = prompt[Symbol.asyncIterator]();
        for (const uuid of [a, b]) {
          const input = (await inputs.next()).value;
          yield { ...input, isReplay: true };
          yield {
            type: "result",
            subtype: "success",
            result: uuid,
            num_turns: 1,
            user_message_uuids: [uuid],
          };
          if (uuid === a) yield { type: "prompt_suggestion", suggestion: "run the tests" };
        }
        await inputs.next();
      },
      close: rs.fn(),
    }));
    const session = await new AnthropicProvider().openSession(
      buildParams({ config: { suggestsNextInput: true } }),
    );
    expect(queryMock.mock.calls.at(-1)![0].options.promptSuggestions).toBe(true);
    const events = session.events[Symbol.asyncIterator]();
    const turnEnds = async () => {
      while (((await events.next()).value as ModelSessionEvent).type !== "result");
    };
    await session.sendUserInput({ text: "first", inputId: a });
    await turnEnds();
    expect(await session.nextInputSuggestion!()).toBe("run the tests");
    await session.sendUserInput({ text: "second", inputId: b });
    await turnEnds();
    const unanswered = session.nextInputSuggestion!();
    await session.close();
    expect(await unanswered).toBeNull();
  });

  it("asks Claude for no suggestions unless the session wants them", async () => {
    mockQuery([]);
    const session = await new AnthropicProvider().openSession(buildParams());
    expect(queryMock.mock.calls.at(-1)![0].options).not.toHaveProperty("promptSuggestions");
    expect(await session.nextInputSuggestion!()).toBeNull();
    await session.close();
  });

  it("marks a boundary-consumed steer without creating another native turn", async () => {
    const a = "00000000-0000-4000-8000-000000000001";
    const b = "00000000-0000-4000-8000-000000000002";
    queryMock.mockImplementation(({ prompt }) => ({
      async *[Symbol.asyncIterator]() {
        const inputs = prompt[Symbol.asyncIterator]();
        const first = (await inputs.next()).value;
        yield { ...first, isReplay: true };
        yield { ...(await inputs.next()).value, isReplay: true };
        yield {
          type: "result",
          subtype: "success",
          result: "both",
          num_turns: 2,
          user_message_uuids: [a, b],
        };
      },
      close: rs.fn(),
    }));
    const session = await new AnthropicProvider().openSession(buildParams());
    const events = session.events[Symbol.asyncIterator]();
    await session.sendUserInput({ text: "first", inputId: a });
    await events.next();
    await session.steerUserInput!({ text: "second", inputId: b });
    expect((await events.next()).value).toMatchObject({ inputId: b, state: "consumed" });
    expect((await events.next()).value).toMatchObject({ type: "result", content: "both" });
    await session.close();
  });

  // Stream shapes captured from claude-agent-sdk 0.3.281 with every send
  // stamped with a uuid and origin {kind:"human"} (rome-os/rome#510).
  describe("turns the SDK starts for background tasks", () => {
    const a = "00000000-0000-4000-8000-00000000000a";
    const p = "00000000-0000-4000-8000-00000000000b";
    const say = (text: string, echo?: string) => ({
      type: "assistant",
      session_id: "sdk-thread",
      parent_tool_use_id: null,
      uuid: `assistant-${text}`,
      ...(echo ? { user_message_uuid: echo, user_message_uuids: [echo] } : {}),
      message: { content: [{ type: "text", text }] },
    });
    const result = (text: string, echo: string[], origin?: string, numTurns = 1) => ({
      type: "result",
      subtype: "success",
      result: text,
      num_turns: numTurns,
      stop_reason: numTurns ? "end_turn" : null,
      total_cost_usd: 0,
      duration_ms: 1,
      ...(echo.length ? { user_message_uuid: echo.at(-1), user_message_uuids: echo } : {}),
      ...(origin ? { origin: { kind: origin } } : {}),
    });

    function scripted(script: (sent: () => Promise<{ uuid: string }>) => AsyncGenerator<unknown>) {
      queryMock.mockImplementation(({ prompt }) => {
        const inputs = prompt[Symbol.asyncIterator]();
        return {
          [Symbol.asyncIterator]: () =>
            script(async () => (await inputs.next()).value as { uuid: string }),
          close: rs.fn(),
        };
      });
    }

    async function nextTurn(
      events: AsyncIterator<ModelSessionEvent>,
    ): Promise<ModelSessionEvent[]> {
      const turn: ModelSessionEvent[] = [];
      for (;;) {
        const next = await events.next();
        if (next.done) return turn;
        turn.push(next.value);
        if (next.value.type === "result" || next.value.type === "error") return turn;
      }
    }

    it("tells the account at the provider's first answer, before the turn ends", async () => {
      const order: string[] = [];
      const servedTurn = rs.fn((_sentAt: number) => {
        order.push("served");
      });
      scripted(async function* (sent) {
        const prompt = await sent();
        // The SDK's synthetic message for a failed API call is no answer.
        yield { ...say("API Error: 500", prompt.uuid), uuid: "u-error", error: "server_error" };
        order.push("error");
        yield say("working", prompt.uuid);
        order.push("first answer");
        yield say("still working", prompt.uuid);
        order.push("result");
        yield result("done", [prompt.uuid], "human");
      });
      const sentBefore = Date.now();
      const session = await new AnthropicProvider({
        account: { refusedTurn: rs.fn(), servedTurn },
      }).openSession(buildParams());
      await session.sendUserInput({ text: "go", inputId: SENT });
      await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(order).toEqual(["error", "served", "first answer", "result"]);
      expect(servedTurn).toHaveBeenCalledTimes(1);
      expect(servedTurn.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(sentBefore);
    });

    it("answers a resumed prompt with its own result, past the SDK's empty one (#510)", async () => {
      scripted(async function* (sent) {
        const prompt = await sent();
        yield {
          type: "system",
          subtype: "task_notification",
          task_id: "bstale",
          status: "stopped",
          reason: "worker_restart",
          output_file: "",
          summary: "Background shell command didn't finish before the previous session ended",
        };
        yield result("", [], "task-notification", 0);
        yield { ...prompt, isReplay: true };
        yield say("PONG", prompt.uuid);
        yield result("PONG", [prompt.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(
        buildParams({ thread: { kind: "resume", modelThreadId: "thread-1" } }),
      );
      await session.sendUserInput({ text: "Reply with PONG.", inputId: p });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(turn.filter((m) => m.type === "result")).toEqual([
        expect.objectContaining({ type: "result", content: "PONG" }),
      ]);
    });

    it("prices a resumed turn from its tokens when an empty result came first", async () => {
      scripted(async function* (sent) {
        const prompt = await sent();
        yield result("", [], "task-notification", 0);
        yield { ...prompt, isReplay: true };
        yield say("PONG", prompt.uuid);
        yield {
          ...result("PONG", [prompt.uuid], "human"),
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          // The total the resumed transcript saved, earlier turns included.
          total_cost_usd: 42,
        };
      });
      const session = await new AnthropicProvider().openSession(
        buildParams({
          config: { model: "claude-sonnet-5" },
          thread: { kind: "resume", modelThreadId: "thread-1" },
        }),
      );
      await session.sendUserInput({ text: "Reply with PONG.", inputId: p });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      const reply = turn.find((m) => m.type === "result") as { accounting?: { costUsd?: number } };
      expect(reply.accounting?.costUsd).toBeGreaterThan(0);
      expect(reply.accounting?.costUsd).toBeLessThan(42);
    });

    it("reports a compaction the SDK made partway through a turn", async () => {
      scripted(async function* (sent) {
        const prompt = await sent();
        yield { ...prompt, isReplay: true };
        yield {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 380_000, post_tokens: 42_000 },
        };
        yield say("Done", prompt.uuid);
        yield result("Done", [prompt.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "go on", inputId: p });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(turn.filter((m) => m.type === "model_context_compacted")).toEqual([
        { type: "model_context_compacted", beforeTokens: 380_000, afterTokens: 42_000 },
      ]);
      expect(turn.at(-1)).toMatchObject({ type: "result", content: "Done" });
    });

    it("reports a compaction without the size the SDK left out", async () => {
      scripted(async function* (sent) {
        const prompt = await sent();
        yield { ...prompt, isReplay: true };
        yield {
          type: "system",
          subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 380_000 },
        };
        yield say("Done", prompt.uuid);
        yield result("Done", [prompt.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "go on", inputId: p });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(turn.filter((m) => m.type === "model_context_compacted")).toEqual([
        { type: "model_context_compacted", beforeTokens: 380_000 },
      ]);
    });

    it("takes no suggestion from a turn the SDK starts while idle", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        yield say("The background command finished.");
        yield result("The background command finished.", [], "task-notification");
        yield { type: "prompt_suggestion", suggestion: "show me its output" };
        await sent();
      });
      const session = await new AnthropicProvider().openSession(
        buildParams({ config: { suggestsNextInput: true } }),
      );
      await session.sendUserInput({ text: "go on", inputId: p });
      await nextTurn(session.events[Symbol.asyncIterator]());
      expect(await session.nextInputSuggestion!()).toBeNull();
      await session.close();
    });

    it("keeps a turn the SDK starts while idle out of Rome's next turn", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        // A background task settles while no Rome turn runs.
        yield say("The background command finished.");
        yield result("The background command finished.", [], "task-notification");
        const second = await sent();
        yield { ...second, isReplay: true };
        yield say("It printed MARKER-1", second.uuid);
        yield result("It printed MARKER-1", [second.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "start it", inputId: a });
      expect((await nextTurn(events)).at(-1)).toMatchObject({ type: "result", content: "DONE" });
      await session.sendUserInput({ text: "what did it print?", inputId: p });
      const second = await nextTurn(events);
      await session.close();

      expect(second.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "It printed MARKER-1", turnPhase: "final" },
      ]);
      expect(second.at(-1)).toMatchObject({ type: "result", content: "It printed MARKER-1" });
    });

    it("records the spend of a turn the SDK starts while idle in Rome's next turn", async () => {
      const costed = (text: string, echo: string[], origin: string, total: number) => ({
        ...result(text, echo, origin),
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        total_cost_usd: total,
      });
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield costed("DONE", [first.uuid], "human", 0.5);
        yield say("The background command finished.");
        yield costed("The background command finished.", [], "task-notification", 0.75);
        const second = await sent();
        yield { ...second, isReplay: true };
        yield say("It printed MARKER-1", second.uuid);
        yield costed("It printed MARKER-1", [second.uuid], "human", 1);
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "start it", inputId: a });
      const first = await nextTurn(events);
      await session.sendUserInput({ text: "what did it print?", inputId: p });
      const second = await nextTurn(events);
      await session.close();

      const costOf = (turn: ModelSessionEvent[]) =>
        (turn.at(-1) as { accounting?: { costUsd?: number } }).accounting?.costUsd;
      expect(costOf(first)).toBeCloseTo(0.5);
      expect(costOf(second)).toBeCloseTo(0.5);
    });

    it("hands an SDK-started turn to the Rome send it folds in", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        // The SDK's own turn is running when the next send arrives.
        yield say("Checking the output first.");
        const second = await sent();
        yield { ...second, isReplay: true };
        yield say("FINISHED", second.uuid);
        yield result("FINISHED", [second.uuid], "task-notification", 2);
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "start it", inputId: a });
      await nextTurn(events);
      await session.sendUserInput({ text: "Reply with PONG.", inputId: p });
      const second = await nextTurn(events);
      await session.close();

      expect(second.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "FINISHED", turnPhase: "final" },
      ]);
      expect(second).toContainEqual({ type: "input_status", inputId: p, state: "consumed" });
      expect(second.at(-1)).toMatchObject({ type: "result", content: "FINISHED" });
    });

    it("keeps a notification the SDK folds into a Rome turn inside that turn", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("Running both.", first.uuid);
        yield {
          type: "user",
          isReplay: true,
          uuid: "sdk-notification-1",
          origin: { kind: "task-notification" },
          parent_tool_use_id: null,
          message: { role: "user", content: "<task-notification>…</task-notification>" },
        };
        yield say("Yes, I saw BG.");
        yield result("Yes, I saw BG.", [first.uuid], "human", 3);
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "run both", inputId: a });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(turn.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "Running both.", turnPhase: "commentary" },
        { type: "text", content: "Yes, I saw BG.", turnPhase: "final" },
      ]);
      expect(turn.filter((m) => m.type === "input_status")).toEqual([
        { type: "input_status", inputId: a, state: "consumed" },
      ]);
    });

    it("routes an SDK-started turn's result by its frames, whatever its origin", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        const second = await sent();
        // The SDK runs a turn of its own first; its result carries no origin.
        yield say("Noted the finished task.");
        yield result("Noted the finished task.", []);
        yield { ...second, isReplay: true };
        yield say("PONG", second.uuid);
        yield result("PONG", [second.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "start it", inputId: a });
      await nextTurn(events);
      await session.sendUserInput({ text: "Reply with PONG.", inputId: p });
      const second = await nextTurn(events);
      await session.close();

      expect(second.at(-1)).toMatchObject({ type: "result", content: "PONG" });
      expect(second.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "PONG", turnPhase: "final" },
      ]);
    });

    it("ends a Rome turn whose result echoes nothing but follows its frames", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("Working.", first.uuid);
        yield {
          type: "result",
          subtype: "error_during_execution",
          errors: ["stream closed"],
          num_turns: 2,
          stop_reason: null,
          total_cost_usd: 0,
          duration_ms: 1,
          origin: { kind: "task-notification" },
        };
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "work", inputId: a });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(turn.at(-1)).toMatchObject({ type: "error", error: "stream closed" });
    });

    it("keeps an SDK-started turn's account errors without ending a Rome turn", async () => {
      let quotaMarked = false;
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        yield say("Checking the task.");
        yield {
          type: "result",
          subtype: "error_during_execution",
          errors: ["Claude usage limit reached. Please try again later."],
          num_turns: 1,
          stop_reason: "error",
          total_cost_usd: 0,
          duration_ms: 1,
          origin: { kind: "task-notification" },
        };
      });
      const session = await new AnthropicProvider({
        account: {
          refusedTurn: () => {
            quotaMarked = true;
          },
        },
      }).openSession(buildParams());
      const events: ModelSessionEvent[] = [];
      const collected = (async () => {
        for await (const event of session.events) events.push(event);
      })();
      await session.sendUserInput({ text: "start it", inputId: a });
      await rs.waitFor(() => expect(quotaMarked).toBe(true));
      await session.close();
      await collected;

      expect(events.filter((m) => m.type === "result" || m.type === "error")).toEqual([
        expect.objectContaining({ type: "result", content: "DONE" }),
      ]);
    });

    it("gives a folded send the turn at its first echoing frame, not at its replay", async () => {
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        yield say("Checking the task.");
        const second = await sent();
        yield { ...second, isReplay: true };
        // Still the SDK's reply: the echo marks where the folded send's reply begins.
        yield say("Still checking.");
        yield say("PONG", second.uuid);
        yield result("PONG", [second.uuid], "task-notification", 3);
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "start it", inputId: a });
      await nextTurn(events);
      await session.sendUserInput({ text: "Reply with PONG.", inputId: p });
      const second = await nextTurn(events);
      await session.close();

      expect(second.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "PONG", turnPhase: "final" },
      ]);
      expect(second).toContainEqual({ type: "input_status", inputId: p, state: "consumed" });
    });

    it("holds a carried steer's output until Rome opens its turn, whichever comes first", async () => {
      const b = "00000000-0000-4000-8000-00000000000c";
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("counting", first.uuid);
        const steer = await sent();
        yield result("counting", [first.uuid], "human");
        // The steer's own turn: its first reply frame arrives before its replay.
        yield say("BANANA", steer.uuid);
        yield { ...steer, isReplay: true };
        yield result("BANANA", [steer.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "count", inputId: a });
      expect(await session.steerUserInput!({ text: "then say BANANA", inputId: b })).toBe(
        "accepted",
      );
      const first = await nextTurn(events);
      expect(first).toContainEqual({ type: "input_status", inputId: b, state: "queued" });
      let delivered = false;
      const next = events.next().then((value) => {
        delivered = true;
        return value;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(delivered).toBe(false);
      await session.sendUserInput({ text: "then say BANANA", inputId: b });
      const steerTurn = [(await next).value as ModelSessionEvent, ...(await nextTurn(events))];
      await session.close();

      expect(steerTurn.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "BANANA", turnPhase: "final" },
      ]);
      expect(steerTurn).toContainEqual({ type: "input_status", inputId: b, state: "consumed" });
      expect(steerTurn.at(-1)).toMatchObject({ type: "result", content: "BANANA" });
    });

    // A live SDK stream stays open after its last message; a turn that never
    // ends then shows as a read that times out.
    const terminalsOf = async (events: AsyncIterator<ModelSessionEvent>) =>
      Promise.race([
        nextTurn(events).then((turn) =>
          turn
            .filter((m) => m.type === "result" || m.type === "error")
            .map((m) =>
              m.type === "error" ? `error: ${m.error}` : (m as { content: string }).content,
            ),
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve("no terminal"), 1000)),
      ]);

    it("loses only the pending reply when a frameless SDK error ends its turn", async () => {
      const q = "00000000-0000-4000-8000-0000000000f1";
      const r = "00000000-0000-4000-8000-0000000000f2";
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("DONE", first.uuid);
        yield result("DONE", [first.uuid], "human");
        const pending = await sent();
        // An SDK-started turn fails before streaming: no frames, no echo, no origin.
        yield {
          type: "result",
          subtype: "error_during_execution",
          errors: ["overloaded"],
          num_turns: 0,
          stop_reason: null,
          total_cost_usd: 0,
          duration_ms: 1,
        };
        yield { ...pending, isReplay: true };
        yield say("P-REPLY", pending.uuid);
        yield result("P-REPLY", [pending.uuid], "human");
        for (const reply of ["Q-REPLY", "R-REPLY"]) {
          const next = await sent();
          yield { ...next, isReplay: true };
          yield say(reply, next.uuid);
          yield result(reply, [next.uuid], "human");
        }
        await new Promise(() => {});
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "start", inputId: a });
      await terminalsOf(events);
      await session.sendUserInput({ text: "P", inputId: p });
      const pTurn = await terminalsOf(events);
      await session.sendUserInput({ text: "Q", inputId: q });
      const qTurn = await terminalsOf(events);
      await session.sendUserInput({ text: "R", inputId: r });
      const rTurn = await terminalsOf(events);
      await session.close();

      expect([pTurn, qTurn, rTurn]).toEqual([["error: overloaded"], ["Q-REPLY"], ["R-REPLY"]]);
    });

    it("ends every turn when another caller's turn opens before a carried steer", async () => {
      const steer = "00000000-0000-4000-8000-0000000000e1";
      const other = "00000000-0000-4000-8000-0000000000e2";
      scripted(async function* (sent) {
        const first = await sent();
        yield { ...first, isReplay: true };
        yield say("counting", first.uuid);
        const s = await sent();
        yield result("counting", [first.uuid], "human");
        const b = await sent();
        // The SDK answers the carried steer first, then the other caller's send.
        yield { ...s, isReplay: true };
        yield say("S-REPLY", s.uuid);
        yield result("S-REPLY", [s.uuid], "human");
        yield { ...b, isReplay: true };
        yield say("B-REPLY", b.uuid);
        yield result("B-REPLY", [b.uuid], "human");
        await new Promise(() => {});
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      const events = session.events[Symbol.asyncIterator]();
      await session.sendUserInput({ text: "count", inputId: a });
      await session.steerUserInput!({ text: "steer", inputId: steer });
      await terminalsOf(events);
      // Another caller's turn opens before the input lane adopts the steer.
      await session.sendUserInput({ text: "other caller", inputId: other });
      const bTurn = await terminalsOf(events);
      await session.sendUserInput({ text: "steer", inputId: steer });
      const steerTurn = await terminalsOf(events);
      await session.close();

      // The two swap replies, as on main; neither turn is left without a terminal.
      expect([bTurn, steerTurn]).toEqual([["S-REPLY"], ["B-REPLY"]]);
    });

    it("stamps sends without an inputId and reports no input status for them", async () => {
      const sends: { uuid?: string; origin?: unknown }[] = [];
      scripted(async function* (sent) {
        const prompt = await sent();
        sends.push(prompt);
        yield { ...prompt, isReplay: true };
        yield say("ok", prompt.uuid);
        yield result("ok", [prompt.uuid], "human");
      });
      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "title this" });
      const turn = await nextTurn(session.events[Symbol.asyncIterator]());
      await session.close();

      expect(sends[0]?.uuid).toEqual(expect.any(String));
      expect(sends[0]?.origin).toEqual({ kind: "human" });
      expect(turn.filter((m) => m.type === "input_status")).toEqual([]);
      expect(turn.at(-1)).toMatchObject({ type: "result", content: "ok" });
    });
  });

  beforeEach(() => {
    rs.clearAllMocks();
    markAnthropicAuthRevokedMock.mockResolvedValue(undefined);
    clearAnthropicAuthRevokedMock.mockResolvedValue(undefined);
    mockQuery([
      {
        type: "result",
        subtype: "success",
        result: "Done",
        num_turns: 1,
        stop_reason: "end_turn",
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);
  });

  it("allows TodoWrite as a builtin tool", () => {
    const provider = new AnthropicProvider();

    expect(provider.builtinTools.has("TodoWrite")).toBe(true);
  });

  it("limits MCP servers to the ones Rome passes", async () => {
    const provider = new AnthropicProvider();
    const session = await provider.openSession(buildParams());

    expect(queryMock.mock.calls[0]![0].options.strictMcpConfig).toBe(true);

    await session.close();
  });

  it("asks the builtin gate before each tool call, and denies a refused one", async () => {
    const refusal = rs.fn(async (tool: string) => (tool === "Bash" ? "No shell here." : null));
    const session = await new AnthropicProvider().openSession({
      ...buildParams(),
      builtinGate: { limited: () => true, refusal },
    });
    const [matcher] = queryMock.mock.calls[0]![0].options.hooks.PreToolUse;
    const hook = matcher.hooks[0];
    const signal = new AbortController().signal;
    const preToolUse = (tool_name: string) => ({
      hook_event_name: "PreToolUse",
      tool_name,
      tool_input: { command: "rome-node device" },
      tool_use_id: "t1",
      session_id: "s",
      transcript_path: "",
      cwd: "/",
    });

    expect(await hook(preToolUse("Bash"), "t1", { signal })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "No shell here.",
      },
    });
    expect(await hook(preToolUse("WebSearch"), "t2", { signal })).toEqual({});
    expect(refusal).toHaveBeenCalledWith("Bash", { command: "rome-node device" });
    // Rome's own tools check the turn themselves, so the gate is not asked;
    // another MCP server's tool is.
    refusal.mockClear();
    expect(await hook(preToolUse("mcp__actions__execute_action"), "t3", { signal })).toEqual({});
    expect(refusal).not.toHaveBeenCalled();
    await hook(preToolUse("mcp__chromium__navigate"), "t4", { signal });
    expect(refusal).toHaveBeenCalledWith("mcp__chromium__navigate", expect.anything());

    await session.close();
  });

  it("adds no hook without a builtin gate", async () => {
    const session = await new AnthropicProvider().openSession(buildParams());
    expect(queryMock.mock.calls[0]![0].options.hooks).toBeUndefined();
    await session.close();
  });

  it("attributes commits and PRs to Rome OS through SDK flag settings", async () => {
    const session = await new AnthropicProvider().openSession(buildParams());

    expect(queryMock.mock.calls[0]![0].options).toMatchObject({
      settingSources: ["project"],
      settings: {
        attribution: {
          commit: "Co-Authored-By: Rome OS <noreply@romeos.cc>",
          pr: "🤖 Generated with [Rome OS](https://github.com/rome-os/rome)",
        },
      },
    });

    await session.close();
  });

  it("uses SDK outputFormat and publishes only the native structured terminal", async () => {
    const schema = {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
      additionalProperties: false,
    };
    const structuredOutput = { value: 7 };
    mockQuery([
      {
        type: "assistant",
        uuid: "assistant-structured",
        session_id: "claude-structured",
        parent_tool_use_id: null,
        user_message_uuid: SENT,
        message: { content: [{ type: "text", text: JSON.stringify(structuredOutput) }] },
      },
      {
        type: "result",
        subtype: "success",
        result: JSON.stringify(structuredOutput),
        structured_output: structuredOutput,
        num_turns: 1,
        stop_reason: "end_turn",
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);

    const session = await new AnthropicProvider().openSession(
      buildParams({ config: { outputSchema: schema } }),
    );
    await session.sendUserInput({ text: "return seven", inputId: SENT });
    const events = await collectEvents(session);

    expect(queryMock.mock.calls[0]![0].options.outputFormat).toEqual({
      type: "json_schema",
      schema,
    });
    expect(events.some((event) => event.type === "text" || event.type === "text_delta")).toBe(
      false,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "result",
        content: JSON.stringify(structuredOutput),
        structuredOutput,
      }),
    );
    await session.close();
  });

  it("rejects native structured output that does not match outputSchema", async () => {
    mockQuery([
      {
        type: "result",
        subtype: "success",
        result: '{"value":"seven"}',
        structured_output: { value: "seven" },
        num_turns: 1,
        stop_reason: "end_turn",
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);
    const session = await new AnthropicProvider().openSession(
      buildParams({
        config: {
          outputSchema: {
            type: "object",
            properties: { value: { type: "integer" } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      }),
    );
    await session.sendUserInput({ text: "return seven" });

    expect(await collectEvents(session)).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("failed validation"),
      }),
    );
    await session.close();
  });

  it("surfaces SDK structured-output retry exhaustion as a failed turn", async () => {
    mockQuery([
      {
        type: "result",
        subtype: "error_max_structured_output_retries",
        errors: [],
        num_turns: 1,
        stop_reason: null,
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);
    const session = await new AnthropicProvider().openSession(
      buildParams({
        config: {
          outputSchema: {
            type: "object",
            properties: { value: { type: "integer" } },
            required: ["value"],
            additionalProperties: false,
          },
        },
      }),
    );
    await session.sendUserInput({ text: "return a value" });
    expect(await collectEvents(session)).toContainEqual(
      expect.objectContaining({
        type: "error",
        error: expect.stringContaining("error_max_structured_output_retries"),
      }),
    );
    await session.close();
  });

  it.each([
    "startup",
    "partial",
    "completed-block",
  ])("aborts the Query during %s and preserves received output", async (phase) => {
    let controller!: AbortController;
    let begin!: () => void;
    const begun = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const q = {
      interrupt: rs.fn(),
      close: rs.fn(),
      async *[Symbol.asyncIterator]() {
        if (phase === "partial") {
          yield {
            type: "stream_event",
            parent_tool_use_id: null,
            user_message_uuid: SENT,
            event: {
              type: "content_block_delta",
              delta: { type: "text_delta", text: "Saved work" },
            },
          };
        }
        if (phase === "completed-block") {
          yield {
            type: "assistant",
            uuid: "assistant-before-stop",
            session_id: "persisted-thread",
            parent_tool_use_id: null,
            user_message_uuid: SENT,
            message: { content: [{ type: "text", text: "Saved work" }] },
          };
        }
        begin();
        if (!controller.signal.aborted) {
          await new Promise<void>((resolve) =>
            controller.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        }
        if (phase === "completed-block") return;
        throw new AbortError("Cancelled");
      },
    };
    queryMock.mockImplementation(({ options }) => {
      controller = options.abortController;
      return q;
    });
    const session = await new AnthropicProvider().openSession(buildParams());
    await session.sendUserInput({ text: "work", inputId: SENT });
    const collected = collectEvents(session);
    await begun;
    await session.interrupt("user-stop");
    const messages = await collected;
    expect(q.interrupt).not.toHaveBeenCalled();
    expect(q.close).not.toHaveBeenCalled();
    expect(controller.signal.aborted).toBe(true);
    // The abort's own result says the turn was stopped, not completed, so the
    // session hands the turn's inputs on.
    expect(messages.filter((message) => message.type === "result")).toEqual([
      {
        type: "result",
        content: phase === "startup" ? "" : "Saved work",
        accounting: expect.objectContaining({ stop: { reason: "interrupted" } }),
      },
    ]);
    if (phase !== "startup") {
      expect(messages).toContainEqual({ type: "text", content: "Saved work", turnPhase: "final" });
    }
    expect(messages.find((m) => m.type === "result")).not.toHaveProperty("position.checkpointId");
    await expect(session.sendUserInput({ text: "next" })).rejects.toThrow("closed");
    await session.close();
  });

  it.each([
    { label: "the current assistant checkpoint", interruptedCheckpoint: "assistant-current" },
    { label: "no checkpoint", interruptedCheckpoint: undefined },
  ])("does not publish $label when interrupted after a successful turn", async ({
    interruptedCheckpoint,
  }) => {
    let controller!: AbortController;
    let beginInterruptibleTurn!: () => void;
    const interruptibleTurnBegun = new Promise<void>((resolve) => {
      beginInterruptibleTurn = resolve;
    });
    queryMock.mockImplementation(({ prompt, options }) => {
      controller = options.abortController;
      return {
        async *[Symbol.asyncIterator]() {
          const inputs = prompt[Symbol.asyncIterator]();
          const first = (await inputs.next()).value;
          yield {
            type: "assistant",
            uuid: "assistant-previous",
            session_id: "persisted-thread",
            parent_tool_use_id: null,
            user_message_uuid: first.uuid,
            message: { content: [{ type: "text", text: "Previous turn" }] },
          };
          yield {
            type: "result",
            subtype: "success",
            result: "Previous turn",
            num_turns: 1,
            stop_reason: "end_turn",
            total_cost_usd: 0,
            duration_ms: 1,
          };

          const second = (await inputs.next()).value;
          if (interruptedCheckpoint) {
            yield {
              type: "assistant",
              uuid: interruptedCheckpoint,
              session_id: "persisted-thread",
              parent_tool_use_id: null,
              user_message_uuid: second.uuid,
              message: { content: [{ type: "text", text: "Current turn" }] },
            };
          }
          beginInterruptibleTurn();
          if (!controller.signal.aborted) {
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
          throw new AbortError("Cancelled");
        },
        close: rs.fn(),
      };
    });

    const session = await new AnthropicProvider().openSession(buildParams());
    const events = session.events[Symbol.asyncIterator]();
    await session.sendUserInput({ text: "first" });
    expect((await events.next()).value).toMatchObject({
      type: "text",
      content: "Previous turn",
    });
    expect((await events.next()).value).toMatchObject({
      type: "result",
      content: "Previous turn",
      position: { checkpointId: "assistant-previous" },
    });

    await session.sendUserInput({ text: "second" });
    const remaining = (async () => {
      const messages: ModelSessionEvent[] = [];
      for (;;) {
        const next = await events.next();
        if (next.done) return messages;
        messages.push(next.value);
        if (next.value.type === "result") return messages;
      }
    })();
    await interruptibleTurnBegun;
    await session.interrupt("user-stop");
    // No position: the assistant message seen before the abort is no fork point.
    expect(await remaining).toContainEqual({
      type: "result",
      content: interruptedCheckpoint ? "Current turn" : "",
      reasoningEffort: "high",
      accounting: expect.objectContaining({ stop: { reason: "interrupted" } }),
    });
    await session.close();
  });

  it("opens a new query on the same thread for the input after an interrupt", async () => {
    let controller!: AbortController;
    let beginSecondTurn!: () => void;
    const secondTurnBegun = new Promise<void>((resolve) => {
      beginSecondTurn = resolve;
    });
    queryMock.mockImplementation(({ prompt, options }) => {
      const reopened = options.resume !== undefined;
      if (!reopened) controller = options.abortController;
      return {
        async *[Symbol.asyncIterator]() {
          const inputs = prompt[Symbol.asyncIterator]();
          const sent = (await inputs.next()).value;
          yield {
            type: "assistant",
            uuid: reopened ? "assistant-after" : "assistant-before",
            session_id: "persisted-thread",
            parent_tool_use_id: null,
            user_message_uuid: sent.uuid,
            message: { content: [{ type: "text", text: "Hello" }] },
          };
          if (reopened) {
            yield {
              type: "result",
              subtype: "success",
              result: "Hello",
              num_turns: 1,
              stop_reason: "end_turn",
              total_cost_usd: 0,
              duration_ms: 1,
            };
            return;
          }
          beginSecondTurn();
          if (!controller.signal.aborted) {
            await new Promise<void>((resolve) =>
              controller.signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
          throw new AbortError("Cancelled");
        },
        close: rs.fn(),
      };
    });

    const session = await new AnthropicProvider().openSession(buildParams());
    const events = session.events[Symbol.asyncIterator]();
    const nextResult = async () => {
      for (;;) {
        const next = await events.next();
        if (next.done || next.value.type === "result") return next.value;
      }
    };
    await session.sendUserInput({ text: "first" });
    const interrupted = nextResult();
    await secondTurnBegun;
    const threadId = session.modelThreadId;
    await session.interrupt("user-stop");
    expect(await interrupted).toMatchObject({ type: "result", content: "Hello" });

    const reopened = nextResult();
    await session.sendUserInput({ text: "second" });
    expect(await reopened).toMatchObject({
      type: "result",
      position: { checkpointId: "assistant-after" },
    });

    expect(threadId).toBeDefined();
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(queryMock.mock.calls[1]?.[0].options.resume).toBe(threadId);
    expect(session.modelThreadId).toBe(threadId);
    await session.close();
  });

  it("projects top-level TodoWrite snapshots while preserving generic tool events", async () => {
    const todoMessage = (id: string, todos: unknown, parentToolUseId: string | null = null) => ({
      type: "assistant",
      uuid: `assistant-${id}`,
      session_id: "claude-session",
      parent_tool_use_id: parentToolUseId,
      user_message_uuid: SENT,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }],
      },
    });
    mockQuery([
      todoMessage("todo-1", [
        {
          content: "Inspect the provider",
          activeForm: "Inspecting the provider",
          status: "completed",
        },
        { content: "Build the panel", activeForm: "Building the panel", status: "in_progress" },
      ]),
      // A malformed non-empty list must not clear the last valid snapshot.
      todoMessage("todo-bad", [{ content: "Unknown", activeForm: "Unknown", status: "blocked" }]),
      // SDK-internal child streams cannot replace the parent Plan.
      todoMessage(
        "todo-child",
        [{ content: "Child work", activeForm: "Doing child work", status: "in_progress" }],
        "toolu-subagent",
      ),
      todoMessage("todo-2", [
        {
          content: "Inspect the provider",
          activeForm: "Inspecting the provider",
          status: "completed",
        },
        { content: "Build the panel", activeForm: "Building the panel", status: "completed" },
        { content: "Verify in browser", activeForm: "Verifying in browser", status: "in_progress" },
      ]),
      {
        type: "result",
        subtype: "success",
        result: "Done",
        num_turns: 1,
        stop_reason: "end_turn",
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);

    const provider = new AnthropicProvider();
    const session = await provider.openSession(buildParams());
    await session.sendUserInput({ text: "plan it", inputId: SENT });
    const messages = await collectEvents(session);

    expect(messages.filter((message) => message.type === "plan_update")).toEqual([
      {
        type: "plan_update",
        plan: {
          steps: [
            {
              text: "Inspect the provider",
              activeText: "Inspecting the provider",
              status: "completed",
            },
            {
              text: "Build the panel",
              activeText: "Building the panel",
              status: "in_progress",
            },
          ],
        },
      },
      {
        type: "plan_update",
        plan: {
          steps: [
            {
              text: "Inspect the provider",
              activeText: "Inspecting the provider",
              status: "completed",
            },
            { text: "Build the panel", activeText: "Building the panel", status: "completed" },
            {
              text: "Verify in browser",
              activeText: "Verifying in browser",
              status: "in_progress",
            },
          ],
        },
      },
    ]);
    expect(messages.filter((message) => message.type === "tool_use")).toHaveLength(4);
    await session.close();
  });

  it("disposes the SDK query after an events consumer returns at a terminal", async () => {
    const sdkQuery = mockQuery([
      {
        type: "result",
        subtype: "success",
        result: "Done",
        num_turns: 1,
        stop_reason: "end_turn",
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);
    const provider = new AnthropicProvider();
    const session = await provider.openSession(buildParams());
    const events = session.events[Symbol.asyncIterator]();

    const terminal = await events.next();
    expect(terminal.value).toMatchObject({ type: "result" });

    // Fork consumers intentionally stop at the first terminal block. Returning
    // the provider event iterator must not make the later ModelSession.close()
    // mistake "stream ended" for "SDK query already disposed".
    await events.return?.();
    await session.close();

    expect(sdkQuery.close).toHaveBeenCalledOnce();
  });

  it("opens forked Claude sessions with native resume fork options and a separate input queue", async () => {
    const provider = new AnthropicProvider();

    const source = await provider.openSession(buildParams());
    const forkSession = await provider.openSession(
      buildBranchParams(
        { lifetime: "kept", checkpointId: "assistant-message-at-t2" },
        { config: { model: "claude-fork", systemPrompt: "fork system" } },
      ),
    );

    // The branch names its own thread before it opens.
    expect(forkSession.modelThreadId).toMatch(UUID_PATTERN);
    expect(forkSession.modelThreadId).not.toBe("source-thread");
    expect(queryMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        options: expect.objectContaining({
          model: "claude-fork",
          systemPrompt: "fork system",
          resume: "source-thread",
          forkSession: true,
          sessionId: forkSession.modelThreadId,
          resumeSessionAt: "assistant-message-at-t2",
        }),
      }),
    );
    expect(queryMock.mock.calls[0]![0].prompt).not.toBe(queryMock.mock.calls[1]![0].prompt);

    await forkSession.close();
    await source.close();
  });

  describe("session resume gating", () => {
    it("starts a new thread under an SDK id the provider mints", async () => {
      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams({ thread: { kind: "new" } }));

      expect(queryMock.mock.calls[0]![0].options.sessionId).toMatch(UUID_PATTERN);
      expect(queryMock.mock.calls[0]![0].options.resume).toBeUndefined();

      await session.close();
    });

    it("resumes the thread the run names", async () => {
      const provider = new AnthropicProvider();
      const session = await provider.openSession(
        buildParams({ thread: { kind: "resume", modelThreadId: "sdk-thread-123" } }),
      );

      expect(queryMock.mock.calls[0]![0].options).toMatchObject({ resume: "sdk-thread-123" });
      expect(queryMock.mock.calls[0]![0].options.sessionId).toBeUndefined();

      await session.close();
    });

    it("exposes the SDK session id as modelThreadId once a turn produces content", async () => {
      mockQuery([
        {
          type: "assistant",
          session_id: "sdk-thread-xyz",
          parent_tool_use_id: null,
          user_message_uuid: SENT,
          uuid: "u1",
          message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
        },
        {
          type: "result",
          subtype: "success",
          result: "hi",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());

      expect(session.modelThreadId).toBeUndefined();
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);
      expect(session.modelThreadId).toBe("sdk-thread-xyz");
      expect(messages.at(-1)).toMatchObject({
        type: "result",
        position: { provider: "anthropic", modelThreadId: "sdk-thread-xyz", checkpointId: "u1" },
      });

      await session.close();
    });
  });

  it("marks quota before exposing a usage-limit terminal", async () => {
    mockQuery([
      {
        type: "result",
        subtype: "error",
        errors: ["Claude usage limit reached. Please try again later."],
        num_turns: 1,
        stop_reason: "error",
        total_cost_usd: 0,
        duration_ms: 1,
      },
    ]);
    let quotaMarked = false;
    const provider = new AnthropicProvider({
      env: { PATH: "/usr/bin" },
      account: {
        refusedTurn: () => {
          quotaMarked = true;
        },
      },
    });
    const session = await provider.openSession(buildParams());

    const terminal = await session.events[Symbol.asyncIterator]().next();

    expect(quotaMarked).toBe(true);
    expect(terminal.value).toMatchObject({ type: "error", code: "usage_limit" });
    await session.close();
  });

  it("classifies a session-limit result and reports its reset instant", async () => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-11-03T03:00:00Z"));
    try {
      mockQuery([
        {
          type: "result",
          subtype: "error",
          errors: ["You've hit your session limit · resets 9:10pm (America/Los_Angeles)"],
          num_turns: 1,
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      const refusedTurn = rs.fn();
      const session = await new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: { refusedTurn },
      }).openSession(buildParams());
      expect((await session.events[Symbol.asyncIterator]().next()).value).toMatchObject({
        type: "error",
        code: "usage_limit",
      });
      expect(refusedTurn).toHaveBeenCalledWith({
        kind: "usage",
        until: "2026-11-03T05:10:00.000Z",
      });
      await session.close();
    } finally {
      rs.useRealTimers();
    }
  });

  // The SDK ends a turn that hit an API error with a synthetic assistant
  // message flagged `error`, then a `success` result flagged `is_error` whose
  // `result` is the error text.
  describe("turns that end on an API error", () => {
    const apiErrorText = "API Error: 500 Internal server error";
    const syntheticApiError = (text: string) => ({
      type: "assistant",
      session_id: "sdk-thread-xyz",
      parent_tool_use_id: null,
      uuid: "u-error",
      error: "server_error",
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    const apiErrorResult = (text: string) => ({
      type: "result",
      subtype: "success",
      is_error: true,
      api_error_status: 500,
      result: text,
      num_turns: 1,
      stop_reason: "stop_sequence",
      total_cost_usd: 0,
      duration_ms: 1,
    });

    it("drops an SDK error kind that a later top-level message moved past", async () => {
      mockQuery([
        { ...syntheticApiError(apiErrorText), user_message_uuid: SENT },
        {
          type: "assistant",
          uuid: "assistant-after-error",
          session_id: "sdk-session",
          parent_tool_use_id: null,
          message: { role: "assistant", content: [] },
        },
        apiErrorResult(apiErrorText),
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);

      expect(messages.at(-1)).toMatchObject({ type: "error", error: apiErrorText });
      expect(messages.at(-1)).not.toHaveProperty("providerError");
    });

    it.each([
      [
        "a 404 the CLI words as an issue with the model",
        "model_not_found",
        404,
        "There's an issue with the selected model (claude-test). It may not exist or you may not have access to it.",
      ],
      [
        "a 403 the CLI words as a failed authentication",
        "authentication_failed",
        403,
        "Failed to authenticate. API Error: 403 Your account does not have access to model: claude-test",
      ],
    ])("reads %s as the model refused to the login, not the credential", async (_, error, status, text) => {
      mockQuery([
        { ...syntheticApiError(text), error, user_message_uuid: SENT },
        { ...apiErrorResult(text), api_error_status: status },
      ]);
      const refusedTurn = rs.fn();
      const session = await new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: { refusedTurn },
      }).openSession(buildParams());
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);

      expect(messages.at(-1)).toMatchObject({
        type: "error",
        error: text,
        code: "model_unavailable",
        provider: "anthropic",
        reason: "model_access_denied",
        httpStatus: status,
      });
      expect(refusedTurn).toHaveBeenCalledWith({ kind: "model", model: "claude-test" });
      expect(markAnthropicAuthRevokedMock).not.toHaveBeenCalled();
    });

    it("keeps a 403 that names no model a failed authentication", async () => {
      const text = "Failed to authenticate. API Error: 403 OAuth token has been revoked";
      mockQuery([
        { ...syntheticApiError(text), error: "authentication_failed", user_message_uuid: SENT },
        { ...apiErrorResult(text), api_error_status: 403 },
      ]);
      const refusedTurn = rs.fn();
      const session = await new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: { refusedTurn },
      }).openSession(buildParams());
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);

      expect(messages.at(-1)).not.toHaveProperty("reason");
      expect(refusedTurn).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "model" }));
    });

    it("ends the turn with an error terminal and publishes none of its text as the answer", async () => {
      // The turn's first frame carries the echo of the send it answers.
      mockQuery([
        { ...syntheticApiError(apiErrorText), user_message_uuid: SENT },
        apiErrorResult(apiErrorText),
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);

      expect(messages.filter((m) => m.type === "text")).toEqual([]);
      expect(messages.filter((m) => m.type === "result")).toEqual([]);
      expect(messages.at(-1)).toMatchObject({
        type: "error",
        error: apiErrorText,
        httpStatus: 500,
        providerError: "server_error",
      });
      expect(messages.at(-1)).not.toHaveProperty("code");
      // A failed turn is no fork point and proves nothing about the credential.
      expect(messages.at(-1)).not.toHaveProperty("position");
      expect(clearAnthropicAuthRevokedMock).not.toHaveBeenCalled();

      await session.close();
    });

    it("keeps the text written before the API error as commentary", async () => {
      mockQuery([
        {
          type: "assistant",
          parent_tool_use_id: null,
          user_message_uuid: SENT,
          message: { content: [{ type: "text", text: "Let me update the config." }] },
        },
        syntheticApiError(apiErrorText),
        apiErrorResult(apiErrorText),
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);
      await session.close();

      expect(messages.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "Let me update the config.", turnPhase: "commentary" },
      ]);
      expect(messages.at(-1)).toMatchObject({ type: "error", error: apiErrorText });
    });

    it("names the API error status when the result carries no text", async () => {
      mockQuery([apiErrorResult("")]);

      const session = await new AnthropicProvider().openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages.at(-1)).toMatchObject({ type: "error", error: "Claude API error (500)" });
    });

    it("publishes the real answer when the SDK skips a trailing error notice", async () => {
      // The SDK can stream the notice yet still report the turn as a success
      // whose result is the model's text.
      mockQuery([
        {
          type: "assistant",
          parent_tool_use_id: null,
          user_message_uuid: SENT,
          message: { content: [{ type: "text", text: "The config is updated." }] },
        },
        syntheticApiError(apiErrorText),
        {
          type: "result",
          subtype: "success",
          is_error: false,
          result: "The config is updated.",
          num_turns: 1,
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "hi", inputId: SENT });
      const messages = await collectEvents(session);
      await session.close();

      expect(messages.filter((m) => m.type === "text")).toEqual([
        { type: "text", content: "The config is updated.", turnPhase: "final" },
      ]);
      expect(messages.at(-1)).toMatchObject({ type: "result" });
    });

    it("classifies the error text like an error result's", async () => {
      const limitText = "Claude usage limit reached. Please try again later.";
      mockQuery([apiErrorResult(limitText)]);
      let quotaMarked = false;
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: {
          refusedTurn: () => {
            quotaMarked = true;
          },
        },
      });
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(quotaMarked).toBe(true);
      expect(messages.at(-1)).toMatchObject({
        type: "error",
        error: limitText,
        code: "usage_limit",
      });
    });
  });

  describe("auth revoked handling", () => {
    it("tags invalid-credential result errors and waits for the revoked marker before terminal error", async () => {
      mockQuery([
        {
          type: "result",
          subtype: "error",
          errors: ["Failed to authenticate. API Error: 401 Invalid authentication credentials"],
          num_turns: 1,
          stop_reason: "error",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      let resolveMarker!: () => void;
      let resolveMarkerStarted!: () => void;
      const markerStarted = new Promise<void>((resolve) => {
        resolveMarkerStarted = resolve;
      });
      const markerDone = new Promise<void>((resolve) => {
        resolveMarker = resolve;
      });
      markAnthropicAuthRevokedMock.mockImplementationOnce(async () => {
        resolveMarkerStarted();
        await markerDone;
      });
      let authStateMarked = false;
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: {
          refusedTurn: () => {
            authStateMarked = true;
          },
        },
      });
      const session = await provider.openSession(buildParams());
      const iter = session.events[Symbol.asyncIterator]();
      const next = iter.next();

      await markerStarted;
      let terminalEmitted = false;
      void next.then(() => {
        terminalEmitted = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(terminalEmitted).toBe(false);
      expect(authStateMarked).toBe(false);

      resolveMarker();
      const terminal = await next;

      expect(markAnthropicAuthRevokedMock).toHaveBeenCalledTimes(1);
      expect(authStateMarked).toBe(true);
      expect(terminal).toMatchObject({
        done: false,
        value: {
          type: "error",
          error: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
          code: "auth_revoked",
        },
      });

      await session.close();
    });

    it("reads a thrown 403 that names the model as the model refused, not the credential", async () => {
      const text =
        "Failed to authenticate. API Error: 403 Your account does not have access to model: claude-test";
      mockThrowingQuery(new Error(text));
      const refusedTurn = rs.fn();
      const session = await new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: { refusedTurn },
      }).openSession(buildParams());

      const messages = await collectEvents(session);

      expect(markAnthropicAuthRevokedMock).not.toHaveBeenCalled();
      expect(refusedTurn).toHaveBeenCalledWith({ kind: "model", model: "claude-test" });
      expect(messages).toEqual([
        {
          type: "error",
          error: text,
          code: "model_unavailable",
          provider: "anthropic",
          reason: "model_access_denied",
        },
      ]);
      await session.close();
    });

    it("reads a failed result whose errors name a 403 on the model as the model refused", async () => {
      const text =
        "Failed to authenticate. API Error: 403 Your account does not have access to model: claude-test";
      mockQuery([
        {
          type: "result",
          subtype: "error",
          errors: [text],
          num_turns: 1,
          stop_reason: "error",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      const refusedTurn = rs.fn();
      const session = await new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        account: { refusedTurn },
      }).openSession(buildParams());
      const terminal = await session.events[Symbol.asyncIterator]().next();

      expect(terminal.value).toMatchObject({ type: "error", code: "model_unavailable" });
      expect(markAnthropicAuthRevokedMock).not.toHaveBeenCalled();
      expect(refusedTurn).toHaveBeenCalledWith({ kind: "model", model: "claude-test" });
      await session.close();
    });

    it("converts thrown invalid-credential stream errors into auth_revoked terminals", async () => {
      mockThrowingQuery(new Error("OAuth token revoked · Please run /login"));
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });
      const session = await provider.openSession(buildParams());

      const messages = await collectEvents(session);

      expect(markAnthropicAuthRevokedMock).toHaveBeenCalledTimes(1);
      expect(messages).toEqual([
        {
          type: "error",
          error: "OAuth token revoked · Please run /login",
          code: "auth_revoked",
        },
      ]);

      await session.close();
    });

    it("scopes invalid stored Anthropic-compatible credentials to the provider API key", async () => {
      mockQuery([
        {
          type: "result",
          subtype: "error",
          errors: ["Failed to authenticate. API Error: 401 Invalid authentication credentials"],
          num_turns: 1,
          stop_reason: "error",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin" },
        settingsRepo: {
          get: rs.fn().mockResolvedValue({
            provider: "deepseek",
            apiKey: "deepseek-key",
            updatedAt: "2026-04-26T00:00:00.000Z",
          }),
        },
      });
      const session = await provider.openSession(buildParams());

      const messages = await collectEvents(session);

      expect(markAnthropicAuthRevokedMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "stored-compatible",
          provider: "deepseek",
          apiKeyHash: expect.any(String),
        }),
      );
      expect(JSON.stringify(markAnthropicAuthRevokedMock.mock.calls[0]?.[0])).not.toContain(
        "deepseek-key",
      );
      expect(messages).toEqual([
        {
          type: "error",
          error: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
          code: "auth_revoked",
        },
      ]);

      await session.close();
    });

    it("does not persist a Claude revoked marker for invalid raw env API keys", async () => {
      mockQuery([
        {
          type: "result",
          subtype: "error",
          errors: ["Failed to authenticate. API Error: 401 Invalid authentication credentials"],
          num_turns: 1,
          stop_reason: "error",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", ANTHROPIC_AUTH_TOKEN: "env-token" },
      });
      const session = await provider.openSession(buildParams());

      const messages = await collectEvents(session);

      expect(markAnthropicAuthRevokedMock).not.toHaveBeenCalled();
      expect(messages).toEqual([
        {
          type: "error",
          error: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
        },
      ]);

      await session.close();
    });
  });

  describe("buildQueryEnv", () => {
    it("passes sandbox mode to the Claude SDK env", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", IS_SANDBOX: "0" },
      });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            effort: "high",
            env: expect.objectContaining({
              PATH: "/usr/bin",
              IS_SANDBOX: "1",
              CLAUDE_CODE_EFFORT_LEVEL: "high",
            }),
          }),
        }),
      );
    });

    it("compacts at the window Rome sets, over an inherited one", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" },
        autoCompactWindowTokens: 400_000,
      });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock.mock.calls[0]![0].options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(
        "400000",
      );
    });

    it("leaves the compact window to Claude Code when Rome sets none", async () => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock.mock.calls[0]![0].options.env).not.toHaveProperty(
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      );
    });

    it("keeps TodoWrite on for plan updates", async () => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock.mock.calls[0]![0].options.env.CLAUDE_CODE_ENABLE_TASKS).toBe("false");
    });

    it("runs Bash in the foreground only, with a one-hour ceiling", async () => {
      // An inherited value does not loosen either setting.
      const provider = new AnthropicProvider({
        env: {
          PATH: "/usr/bin",
          CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0",
          BASH_MAX_TIMEOUT_MS: "600000",
        },
      });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      const env = queryMock.mock.calls[0]![0].options.env;
      expect(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).toBe("1");
      expect(env.BASH_MAX_TIMEOUT_MS).toBe("3600000");
    });

    it.each([
      ["low", "low"],
      ["high", "high"],
      ["xhigh", "xhigh"],
    ] as const)("maps %s reasoning effort to Claude effort %s", async (configured, expected) => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });

      const session = await provider.openSession(
        buildParams({ config: { reasoningEffort: configured } }),
      );
      const events: ModelSessionEvent[] = [];
      for await (const event of session.events) {
        events.push(event);
        if (event.type === "result") break;
      }
      await session.close();

      // Claude fixes effort at open, so that is the effort a turn runs at.
      expect(events.at(-1)).toMatchObject({ reasoningEffort: expected });

      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            effort: expected,
            env: expect.objectContaining({ CLAUDE_CODE_EFFORT_LEVEL: expected }),
          }),
        }),
      );
    });

    it.each([
      ["discord-2", "discord-2"],
      [undefined, undefined],
    ])("passes the config env through, so ROME_CHANNEL %s reaches the agent", async (channel, expected) => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });
      const session = await provider.openSession(
        buildParams({ config: { env: { ROME_CHANNEL: channel } } }),
      );
      await collectEvents(session);
      await session.close();
      expect(queryMock.mock.calls[0]![0].options.env.ROME_CHANNEL).toBe(expected);
    });

    it("turns the silent-turn reminder off for every session", async () => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });
      const session = await provider.openSession(buildParams({ tools: {} }));
      await collectEvents(session);
      await session.close();
      expect(queryMock.mock.calls[0]![0].options.env.CLAUDE_CODE_SILENT_TURN_REMINDER).toBe("0");
    });

    it("drops the defer confirmation line for a private-text agent", async () => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });
      const session = await provider.openSession(
        buildParams({
          tools: { defer: { schedule: async () => ({ ok: true }), finalText: "private" } },
        }),
      );
      await collectEvents(session);
      await session.close();
      const { mcpServers } = queryMock.mock.calls[0]![0].options;
      const defer = mcpServers.ask_user.tools.find(
        (tool: { name: string }) => tool.name === "defer",
      );
      expect(defer.description).not.toContain("write one short line confirming");
    });

    function terminalMcpTools(): string[] | undefined {
      return queryMock.mock.calls[0]![0].options.env.CLAUDE_CODE_TERMINAL_MCP_TOOLS?.split(",");
    }

    // The env and the handler must agree: a tool listed as terminal on a surface
    // where ask_question asks in prose would let an empty reply through.
    it.each([
      ["a place where widgets show", { widgetsShow: true }, true],
      ["a place where none do", { widgetsShow: false }, false],
    ])("lists ask_question as terminal exactly when it parks on a card, on %s", async (_label, overrides, parksOnCard) => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });
      const session = await provider.openSession(buildParams({ tools: overrides }));
      await collectEvents(session);
      await session.close();

      // Claude Code matches tool_use names, which are mcp__<server key>__<tool name>,
      // so the handler is looked up under the same server key and tool name.
      const { mcpServers } = queryMock.mock.calls[0]![0].options;
      const askQuestion = mcpServers.ask_user.tools.find(
        (tool: { name: string }) => tool.name === "ask_question",
      );
      const result = await askQuestion.handler(
        { questions: [{ id: "q1", question: "Which day?", type: "text" }] },
        {},
      );
      const parked = (result.content[0].text as string).includes('"pendingInteraction":true');
      expect(parked).toBe(parksOnCard);
      expect(terminalMcpTools()).toEqual(parksOnCard ? ["mcp__ask_user__ask_question"] : undefined);
    });

    it("appends ask_question after cleaned inherited terminal tools", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", CLAUDE_CODE_TERMINAL_MCP_TOOLS: " mcp__x__y,,mcp__z__w " },
      });
      const session = await provider.openSession(buildParams({ tools: { widgetsShow: true } }));
      await collectEvents(session);
      await session.close();

      expect(terminalMcpTools()).toEqual(["mcp__x__y", "mcp__z__w", "mcp__ask_user__ask_question"]);
    });

    it("does not list ask_question twice when it is already inherited", async () => {
      const provider = new AnthropicProvider({
        env: {
          PATH: "/usr/bin",
          CLAUDE_CODE_TERMINAL_MCP_TOOLS: "mcp__ask_user__ask_question,mcp__x__y",
        },
      });
      const session = await provider.openSession(buildParams({ tools: { widgetsShow: true } }));
      await collectEvents(session);
      await session.close();

      expect(terminalMcpTools()).toEqual(["mcp__ask_user__ask_question", "mcp__x__y"]);
    });

    it("lists a turn-ending tool's former names, so a thread parked on an older call resumes finished", async () => {
      const provider = new AnthropicProvider({ env: { PATH: "/usr/bin" } });
      const parks = {
        name: "connect_service",
        formerNames: ["connect_account"],
        endsTurn: true,
        description: "Shows a card.",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ({ content: [] }),
      };
      const session = await provider.openSession(buildParams({ tools: { sessionTools: [parks] } }));
      await collectEvents(session);
      await session.close();

      expect(terminalMcpTools()).toEqual([
        "mcp__ask_user__connect_service",
        "mcp__ask_user__connect_account",
      ]);
    });

    it("passes inherited terminal tools through unchanged on a non-interactive surface", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", CLAUDE_CODE_TERMINAL_MCP_TOOLS: "mcp__x__y" },
      });
      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(terminalMcpTools()).toEqual(["mcp__x__y"]);
    });

    it("passes stored Anthropic-compatible provider credentials to the Claude SDK env", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", ANTHROPIC_AUTH_TOKEN: "old-token" },
        settingsRepo: {
          get: rs.fn().mockResolvedValue({
            provider: "deepseek",
            apiKey: "deepseek-key",
            updatedAt: "2026-04-26T00:00:00.000Z",
          }),
        },
      });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            model: "deepseek-v4-pro[1m]",
            env: expect.objectContaining({
              PATH: "/usr/bin",
              ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
              ANTHROPIC_AUTH_TOKEN: "deepseek-key",
              ANTHROPIC_MODEL: "deepseek-v4-pro[1m]",
              ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-v4-flash",
              CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-v4-flash",
              CLAUDE_CODE_EFFORT_LEVEL: "high",
            }),
          }),
        }),
      );
    });

    it("uses a custom provider env without inherited Anthropic or Claude Code values", async () => {
      const provider = new AnthropicProvider({
        env: {
          PATH: "/usr/bin",
          ANTHROPIC_API_KEY: "inherited-key",
          ANTHROPIC_MODEL: "inherited-model",
          CLAUDE_CODE_OAUTH_TOKEN: "inherited-oauth",
          ENABLE_TOOL_SEARCH: "true",
        },
        settingsRepo: {
          get: rs.fn().mockResolvedValue({
            provider: "custom",
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
              ANTHROPIC_MODEL: "ep-model",
              ANTHROPIC_DEFAULT_HAIKU_MODEL: "ep-model",
              ANTHROPIC_DEFAULT_SONNET_MODEL: "ep-model",
              ANTHROPIC_DEFAULT_OPUS_MODEL: "ep-model",
              CLAUDE_CODE_SUBAGENT_MODEL: "ep-model",
            },
            updatedAt: "2026-07-16T00:00:00.000Z",
          }),
        },
      });

      const session = await provider.openSession(
        buildParams({ config: { model: "claude-sonnet-5" } }),
      );
      await collectEvents(session);
      await session.close();

      expect(session.model).toBe("ep-model");
      const queryEnv = queryMock.mock.calls[0]![0].options.env;
      expect(queryEnv).toMatchObject({
        PATH: "/usr/bin",
        IS_SANDBOX: "1",
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
        ANTHROPIC_MODEL: "ep-model",
        CLAUDE_CODE_SUBAGENT_MODEL: "ep-model",
        CLAUDE_CODE_EFFORT_LEVEL: "high",
      });
      expect(queryEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(queryEnv.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(queryEnv.ENABLE_TOOL_SEARCH).toBeUndefined();
    });

    it("uses Meta's model id instead of the tier-resolved Claude model", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "anthropic-key" },
        settingsRepo: {
          get: rs.fn().mockResolvedValue({
            provider: "meta",
            apiKey: "meta-key",
            updatedAt: "2026-04-26T00:00:00.000Z",
          }),
        },
      });

      const session = await provider.openSession(
        buildParams({ config: { model: "claude-sonnet-5" } }),
      );
      await collectEvents(session);
      await session.close();

      expect(session.model).toBe("muse-spark-1.1");
      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            model: "muse-spark-1.1",
            env: expect.objectContaining({
              ANTHROPIC_AUTH_TOKEN: "meta-key",
              ANTHROPIC_BASE_URL: "https://api.meta.ai",
              ANTHROPIC_MODEL: "muse-spark-1.1",
            }),
          }),
        }),
      );
      expect(queryMock.mock.calls[0]![0].options.env.ANTHROPIC_API_KEY).toBeUndefined();
    });

    it("passes the stored timezone to the Claude SDK env", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", TZ: "UTC" },
        settingsRepo: {
          get: rs
            .fn()
            .mockImplementation(async (key: string) =>
              key === "guardianTimezone" ? "America/Los_Angeles" : null,
            ),
        },
      });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            env: expect.objectContaining({
              PATH: "/usr/bin",
              TZ: "America/Los_Angeles",
            }),
          }),
        }),
      );
    });

    it("combines stored timezone with Anthropic-compatible provider credentials", async () => {
      const provider = new AnthropicProvider({
        env: { PATH: "/usr/bin", TZ: "UTC" },
        settingsRepo: {
          get: rs.fn().mockImplementation(async (key: string) => {
            if (key === "guardianTimezone") {
              return "America/New_York";
            }
            if (key === ANTHROPIC_COMPATIBLE_CREDENTIALS_SETTING) {
              return {
                provider: "deepseek",
                apiKey: "deepseek-key",
                updatedAt: "2026-04-26T00:00:00.000Z",
              };
            }
            return null;
          }),
        },
      });

      const session = await provider.openSession(buildParams());
      await collectEvents(session);
      await session.close();

      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            env: expect.objectContaining({
              PATH: "/usr/bin",
              TZ: "America/New_York",
              ANTHROPIC_AUTH_TOKEN: "deepseek-key",
              ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
            }),
          }),
        }),
      );
    });
  });

  describe("event translation", () => {
    it("yields text_delta previews from top-level partial stream events only", async () => {
      mockQuery([
        {
          type: "stream_event",
          parent_tool_use_id: null,
          user_message_uuid: SENT,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hel" },
          },
        },
        {
          // A tool-input fragment with no `tool_use` block start to attach to.
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: '{"q":' },
          },
        },
        {
          // SDK-internal subagent stream — must be skipped.
          type: "stream_event",
          parent_tool_use_id: "toolu_sub_1",
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "subagent text" },
          },
        },
        {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "lo" },
          },
        },
        { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } },
        {
          type: "result",
          subtype: "success",
          result: "Hello",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      await session.sendUserInput({ text: "say hello", inputId: SENT });
      const messages = await collectEvents(session);
      await session.close();

      expect(messages).toEqual([
        { type: "text_delta", content: "Hel" },
        { type: "text_delta", content: "lo" },
        // Held until the turn ends with nothing following it → the closing answer.
        { type: "text", content: "Hello", turnPhase: "final" },
        { type: "result", content: "Hello" },
      ]);
      // Deltas only flow when partial messages are requested from the SDK.
      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ includePartialMessages: true }),
        }),
      );
    });

    it("streams thinking, text, and tool input with block ids that match the completed blocks", async () => {
      // Frame order recorded from SDK 0.3.281: block start, deltas, the
      // completed block as its own assistant message, then block stop.
      const frame = (event: Record<string, unknown>) => ({
        type: "stream_event",
        parent_tool_use_id: null,
        user_message_uuid: SENT,
        event,
      });
      mockQuery([
        frame({ type: "message_start", message: { id: "msg_A" } }),
        frame({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
        frame({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Check the" },
        }),
        frame({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: " kernel." },
        }),
        frame({
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig" },
        }),
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: { id: "msg_A", content: [{ type: "thinking", thinking: "Check the kernel." }] },
        },
        frame({ type: "content_block_stop", index: 0 }),
        frame({ type: "content_block_start", index: 1, content_block: { type: "text" } }),
        frame({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Running it." },
        }),
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: { id: "msg_A", content: [{ type: "text", text: "Running it." }] },
        },
        frame({ type: "content_block_stop", index: 1 }),
        frame({
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
        }),
        frame({
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"command":' },
        }),
        frame({
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '"uname -s"}' },
        }),
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            id: "msg_A",
            content: [
              { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "uname -s" } },
            ],
          },
        },
        frame({ type: "content_block_stop", index: 2 }),
        // Next API call: thinking hidden by the provider streams empty deltas.
        frame({ type: "message_start", message: { id: "msg_B" } }),
        frame({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
        frame({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "" },
        }),
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: { id: "msg_B", content: [{ type: "thinking", thinking: "" }] },
        },
        frame({ type: "content_block_start", index: 1, content_block: { type: "text" } }),
        frame({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Linux." },
        }),
        {
          type: "assistant",
          parent_tool_use_id: null,
          message: { id: "msg_B", content: [{ type: "text", text: "Linux." }] },
        },
        {
          type: "result",
          subtype: "success",
          result: "Linux.",
          num_turns: 2,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      await session.sendUserInput({ text: "which kernel?", inputId: SENT });
      const messages = await collectEvents(session);
      await session.close();

      expect(messages.filter((m) => m.type !== "input_status")).toEqual([
        { type: "thinking_delta", blockId: "msg_A:0", content: "Check the" },
        { type: "thinking_delta", blockId: "msg_A:0", content: " kernel." },
        { type: "thinking", content: "Check the kernel.", blockId: "msg_A:0" },
        { type: "text_delta", content: "Running it.", blockId: "msg_A:1" },
        // The tool input's first fragment confirms the held text was narration.
        { type: "text", content: "Running it.", turnPhase: "commentary", blockId: "msg_A:1" },
        {
          type: "tool_input_delta",
          toolUseId: "toolu_1",
          tool: "Bash",
          content: '{"command":',
        },
        { type: "tool_input_delta", toolUseId: "toolu_1", tool: "Bash", content: '"uname -s"}' },
        {
          type: "tool_use",
          id: "toolu_1",
          tool: "Bash",
          input: { command: "uname -s" },
        },
        // No delta and no thinking block for hidden reasoning.
        { type: "text_delta", content: "Linux.", blockId: "msg_B:1" },
        { type: "text", content: "Linux.", turnPhase: "final", blockId: "msg_B:1" },
        { type: "result", content: "Linux." },
      ]);
    });

    it("emits tool_result messages for builtin SDK tools like WebSearch", async () => {
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "toolu_websearch_1",
                name: "WebSearch",
                input: { query: "rome latest" },
              },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_websearch_1",
          tool_use_result: {
            results: [{ title: "Result 1", url: "https://example.com" }],
          },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_websearch_1",
                content: { results: [{ title: "Result 1", url: "https://example.com" }] },
              },
            ],
          },
          session_id: "sess-1",
        },
        {
          type: "result",
          subtype: "success",
          result: "Done",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages).toEqual([
        {
          type: "tool_use",
          id: "toolu_websearch_1",
          tool: "WebSearch",
          input: { query: "rome latest" },
        },
        {
          type: "tool_result",
          toolUseId: "toolu_websearch_1",
          tool: "WebSearch",
          output: { results: [{ title: "Result 1", url: "https://example.com" }] },
          isError: false,
        },
        { type: "result", content: "Done" },
      ]);
    });

    it("tags text followed by a tool call as commentary and the closing text as final", async () => {
      // No stop_reason is set (the SDK never populates it on streamed assistant
      // messages); tagging is by position only — a text block with a tool call
      // after it is mid-turn narration; the last text before `result` is final.
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              { type: "text", text: "Let me check the weather first." },
              { type: "tool_use", id: "toolu_1", name: "WebSearch", input: { query: "weather" } },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_1",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "sunny" }],
          },
          session_id: "sess-1",
        },
        {
          type: "assistant",
          message: { content: [{ type: "text", text: "It's sunny." }] },
        },
        {
          type: "result",
          subtype: "success",
          result: "It's sunny.",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      const texts = messages.filter((m) => m.type === "text");
      expect(texts).toEqual([
        { type: "text", content: "Let me check the weather first.", turnPhase: "commentary" },
        { type: "text", content: "It's sunny.", turnPhase: "final" },
      ]);
    });

    it("tags narration as commentary across per-block messages with no stop_reason", async () => {
      // Mirrors the real agent-SDK shape: stop_reason is always null and one API
      // message is split into one `assistant` message per content block (thinking,
      // text, tool_use arrive separately). The lookahead must still tag the
      // narration before the tool call as commentary and only the trailing text
      // — the one nothing follows but `result` — as the final answer.
      mockQuery([
        { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] } },
        {
          type: "assistant",
          message: { content: [{ type: "text", text: "Let me look that up." }] },
        },
        {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_1",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a\nb" }],
          },
          session_id: "sess-1",
        },
        { type: "assistant", message: { content: [{ type: "thinking", thinking: "ok" }] } },
        {
          type: "assistant",
          message: { content: [{ type: "text", text: "You have two files." }] },
        },
        {
          type: "result",
          subtype: "success",
          result: "You have two files.",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      const texts = messages.filter((m) => m.type === "text");
      expect(texts).toEqual([
        { type: "text", content: "Let me look that up.", turnPhase: "commentary" },
        { type: "text", content: "You have two files.", turnPhase: "final" },
      ]);
    });

    it("preserves send_message image attachments and external MCP image previews but omits an uncorrelated MCP preview on replay", async () => {
      const input = {
        action_name: "system:send_message",
        json_args: {
          attachments: [{ type: "image", source: "/workspace/plot.png", caption: "Plot" }],
        },
      };
      const preview = [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      ];
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "send", name: "mcp__actions__execute_action", input },
              { type: "tool_use", id: "preview", name: "mcp__gallery__preview", input: {} },
            ],
          },
        },
        {
          type: "user",
          isReplay: true,
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "preview", content: preview },
              { type: "tool_result", tool_use_id: "earlier-preview", content: preview },
            ],
          },
          session_id: "sess",
        },
        {
          type: "result",
          subtype: "success",
          result: "Done",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      const session = await new AnthropicProvider().openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();
      expect(messages).toContainEqual(
        expect.objectContaining({ type: "tool_use", id: "send", input }),
      );
      expect(messages).toContainEqual(
        expect.objectContaining({ type: "tool_result", toolUseId: "preview", output: preview }),
      );
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "tool_result",
          toolUseId: "earlier-preview",
          output: [{ type: "text", text: "[image omitted]" }],
        }),
      );
    });

    it.each([
      [true, true],
      [false, true],
      [true, false],
      [false, false],
    ])("omits images from the trace (content block: %s, tool known: %s)", async (block, known) => {
      const content = [
        { type: "text", text: "bound" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      ];
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: known ? "call" : "other",
                name: "mcp__actions__execute_action",
                input: { action_name: "use_computer", json_args: { operation: "observe" } },
              },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "call",
          tool_use_result: { content },
          message: {
            role: "user",
            content: block ? [{ type: "tool_result", tool_use_id: "call", content }] : [],
          },
          session_id: "sess",
        },
        {
          type: "result",
          subtype: "success",
          result: "Done",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);
      const session = await new AnthropicProvider().openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();
      const text = [
        { type: "text", text: "bound" },
        { type: "text", text: "[image omitted]" },
      ];
      expect(messages).toContainEqual(
        expect.objectContaining({ type: "tool_result", output: block ? text : { content: text } }),
      );
    });

    it("falls back to top-level tool_use_result when content blocks are absent", async () => {
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "toolu_action_1",
                name: "execute_action",
                input: { action_name: "demo_action", json_args: { title: "Standup" } },
              },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_action_1",
          tool_use_result: { success: true, data: { id: "evt_123" } },
          message: { role: "user", content: [] },
          session_id: "sess-2",
        },
        {
          type: "result",
          subtype: "success",
          result: "Scheduled",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages).toEqual([
        {
          type: "tool_use",
          id: "toolu_action_1",
          tool: "execute_action",
          input: { action_name: "demo_action", json_args: { title: "Standup" } },
        },
        {
          type: "tool_result",
          toolUseId: "toolu_action_1",
          tool: "execute_action",
          output: { success: true, data: { id: "evt_123" } },
        },
        { type: "result", content: "Scheduled" },
      ]);
    });

    it("preserves tool_result error metadata from content blocks", async () => {
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "toolu_webfetch_1",
                name: "WebFetch",
                input: { url: "https://example.com" },
              },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_webfetch_1",
          tool_use_result: { content: "Request failed" },
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "toolu_webfetch_1",
                content: "Request failed",
                is_error: true,
              },
            ],
          },
          session_id: "sess-3",
        },
        {
          type: "result",
          subtype: "success",
          result: "Handled",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages).toEqual([
        {
          type: "tool_use",
          id: "toolu_webfetch_1",
          tool: "WebFetch",
          input: { url: "https://example.com" },
        },
        {
          type: "tool_result",
          toolUseId: "toolu_webfetch_1",
          tool: "WebFetch",
          output: { content: "Request failed", isError: true },
          isError: true,
        },
        { type: "result", content: "Handled" },
      ]);
    });

    it("normalizes MCP tool names before yielding tool messages", async () => {
      mockQuery([
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                id: "toolu_subagent_1",
                name: "mcp__subagents__explore",
                input: { prompt: "Inspect src/index.ts" },
              },
            ],
          },
        },
        {
          type: "user",
          parent_tool_use_id: "toolu_subagent_1",
          tool_use_result: "Explore complete",
          message: { role: "user", content: [] },
          session_id: "sess-4",
        },
        {
          type: "result",
          subtype: "success",
          result: "Done",
          num_turns: 1,
          stop_reason: "end_turn",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const provider = new AnthropicProvider();
      const session = await provider.openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages).toEqual([
        {
          type: "tool_use",
          id: "toolu_subagent_1",
          tool: "explore",
          input: { prompt: "Inspect src/index.ts" },
        },
        {
          type: "tool_result",
          toolUseId: "toolu_subagent_1",
          tool: "explore",
          output: "Explore complete",
        },
        { type: "result", content: "Done" },
      ]);
    });
  });

  describe("accounting", () => {
    it("counts only the context rows that occupy the window, not the compaction reserve", async () => {
      mockQuery(
        [
          {
            type: "result",
            subtype: "success",
            result: "Done",
            usage: { input_tokens: 10, output_tokens: 1 },
            num_turns: 1,
            stop_reason: "end_turn",
            duration_ms: 5,
          },
        ],
        {
          // The SDK's total includes the reserve here; the used rows sum to 35,000.
          totalTokens: 68000,
          maxTokens: 200000,
          rawMaxTokens: 200000,
          percentage: 34,
          categories: [
            { name: "System prompt", tokens: 5000, color: "x", kind: "used" },
            { name: "Messages", tokens: 30000, color: "x", kind: "used" },
            { name: "Autocompact buffer", tokens: 33000, color: "x", kind: "buffer" },
            { name: "MCP tools", tokens: 9000, color: "x", kind: "deferred", isDeferred: true },
            { name: "Free space", tokens: 123000, color: "x", kind: "free" },
          ],
          gridRows: [],
          model: "claude-sonnet-5",
          memoryFiles: [],
          mcpTools: [],
          agents: [],
          isAutoCompactEnabled: true,
        },
      );
      const provider = new AnthropicProvider();
      const session = await provider.openSession(
        buildParams({ config: { model: "claude-sonnet-5" } }),
      );
      const messages = await collectEvents(session);
      await session.close();
      expect(messages[0]).toMatchObject({
        accounting: {
          context: { usedTokens: 35000, windowTokens: 200000, remainingTokens: 165000 },
        },
      });
    });

    it("attaches normalized accounting metadata to result messages", async () => {
      mockQuery(
        [
          {
            type: "result",
            subtype: "success",
            result: "Done",
            usage: {
              input_tokens: 1000,
              output_tokens: 200,
              cache_read_input_tokens: 300,
              cache_creation_input_tokens: 400,
            },
            num_turns: 2,
            stop_reason: "end_turn",
            total_cost_usd: 0.00789,
            duration_ms: 50,
          },
        ],
        {
          totalTokens: 12345,
          maxTokens: 900000,
          rawMaxTokens: 1000000,
          percentage: 1.2345,
          categories: [],
          gridRows: [],
          model: "claude-sonnet-5",
          memoryFiles: [],
          mcpTools: [],
          agents: [],
          isAutoCompactEnabled: false,
          apiUsage: {
            input_tokens: 30,
            output_tokens: 200,
            cache_read_input_tokens: 10000,
            cache_creation_input_tokens: 0,
          },
        },
      );

      const provider = new AnthropicProvider();
      const session = await provider.openSession(
        buildParams({ config: { model: "claude-sonnet-5" } }),
      );
      const messages = await collectEvents(session);
      await session.close();

      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        type: "result",
        content: "Done",
        accounting: {
          provider: "anthropic",
          model: "claude-sonnet-5",
          usage: {
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 300,
            cacheWriteTokens: 400,
          },
          context: {
            usedTokens: 12345,
            windowTokens: 1000000,
            remainingTokens: 987655,
          },
          costUsd: 0.00789,
          numTurns: 2,
          stop: { reason: "completed", raw: "end_turn" },
          stopReason: "end_turn",
          durationMs: 50,
          rawUsage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 400,
          },
        },
      });
      expect(
        (messages[0] as { type: "result"; accounting?: { costUsd?: number } }).accounting?.costUsd,
      ).toBeCloseTo(0.00789);
      // No output_tokens_details: the provider reported no reasoning count.
      expect(
        (messages[0] as { type: "result"; accounting?: { usage: Record<string, unknown> } })
          .accounting?.usage,
      ).not.toHaveProperty("reasoningTokens");
    });

    it("prices a resumed thread's first result from its tokens, not the SDK's running total", async () => {
      mockQuery([
        {
          type: "result",
          subtype: "success",
          result: "Done",
          usage: {
            input_tokens: 1_000_000,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
          num_turns: 1,
          stop_reason: "end_turn",
          // The total the resumed transcript saved, earlier turns included.
          total_cost_usd: 42,
          duration_ms: 5,
        },
      ]);

      const session = await new AnthropicProvider().openSession(
        buildParams({
          config: { model: "claude-sonnet-5" },
          thread: { kind: "resume", modelThreadId: "thread-1" },
        }),
      );
      const messages = await collectEvents(session);
      await session.close();

      const costUsd = (messages[0] as { accounting?: { costUsd?: number } }).accounting?.costUsd;
      expect(costUsd).toBeGreaterThan(0);
      expect(costUsd).toBeLessThan(42);
    });

    it("reads reasoning tokens from output_tokens_details and maps the stop reason", async () => {
      mockQuery([
        {
          type: "result",
          subtype: "success",
          result: "21",
          usage: {
            input_tokens: 2,
            output_tokens: 63,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 16007,
            output_tokens_details: { thinking_tokens: 60 },
          },
          num_turns: 1,
          stop_reason: "max_tokens",
          terminal_reason: "completed",
          total_cost_usd: 0.1,
          duration_ms: 5,
        },
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages[0]).toMatchObject({
        type: "result",
        accounting: {
          usage: { outputTokens: 63, reasoningTokens: 60 },
          stop: { reason: "max_tokens", raw: "max_tokens" },
          stopReason: "max_tokens",
        },
      });
    });

    it("classifies a prompt that no longer fits the context window", async () => {
      mockQuery([
        {
          type: "result",
          subtype: "error_during_execution",
          errors: ["Prompt is too long"],
          num_turns: 1,
          stop_reason: null,
          terminal_reason: "prompt_too_long",
          total_cost_usd: 0,
          duration_ms: 1,
        },
      ]);

      const session = await new AnthropicProvider().openSession(buildParams());
      const messages = await collectEvents(session);
      await session.close();

      expect(messages[0]).toMatchObject({
        type: "error",
        code: "context_window_exceeded",
      });
    });
  });
});
