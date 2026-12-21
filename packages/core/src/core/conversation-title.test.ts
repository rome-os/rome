import { describe, expect, it, rs } from "@rstest/core";
import { validatePortableOutputSchema } from "../lib/output-schema-validator.js";
import type { ModelProvider, ModelSession, ModelSessionParams } from "./agent-runner.js";
import { executeActionTool } from "../test/tool-calls.js";
import {
  CONVERSATION_TITLE_INPUT_MAX_LENGTH,
  CONVERSATION_TITLE_OUTPUT_SCHEMA,
  clipConversationTitle,
  conversationTitleLength,
  createConversationTitleGenerator,
  normalizeConversationTitle,
} from "./conversation-title.js";
import type { ModelResolver } from "../agent/index.js";

function resultSession(title: string): ModelSession {
  return rawResultSession(JSON.stringify({ title }), { title });
}

function rawResultSession(content: string, structuredOutput?: unknown): ModelSession {
  return {
    providerId: "mock",
    model: "small-model",
    events: (async function* () {
      yield { type: "result" as const, content, structuredOutput, reasoningEffort: "low" };
    })(),
    sendUserInput: rs.fn(async () => undefined),
    interrupt: rs.fn(async () => undefined),
    close: rs.fn(async () => undefined),
  };
}

function generatorFor(session: ModelSession) {
  const provider: ModelProvider = {
    id: "mock",
    builtinTools: new Set(),
    openSession: rs.fn(async () => session),
  };
  const modelResolver: ModelResolver = {
    resolve: rs.fn(async () => ({ modelProvider: provider, model: "small-model" })),
  };
  return createConversationTitleGenerator(modelResolver);
}

describe("conversation title generation", () => {
  it("uses an isolated small model and returns its concise title", async () => {
    const session = resultSession('  "Q4 launch planning"  ');
    let openParams: ModelSessionParams | undefined;
    const provider: ModelProvider = {
      id: "mock",
      builtinTools: new Set(),
      openSession: rs.fn(async (params) => {
        openParams = params;
        return session;
      }),
    };
    const modelResolver: ModelResolver = {
      resolve: rs.fn(async () => ({ modelProvider: provider, model: "small-model" })),
    };

    const title = await createConversationTitleGenerator(modelResolver).generate(
      "Could you help me build a detailed launch plan for Q4?",
    );

    expect(title).toBe("Q4 launch planning");
    expect(modelResolver.resolve).toHaveBeenCalledWith({ kind: "tier", tier: "small" });
    expect(openParams).toMatchObject({
      config: {
        model: "small-model",
        builtinTools: [],
        maxTurns: 1,
        reasoningEffort: "low",
        outputSchema: CONVERSATION_TITLE_OUTPUT_SCHEMA,
      },
      thread: { kind: "new" },
    });
    // The title session serves the model no actions, skills or subagents.
    expect(openParams?.tools.listTools("subagents")).toEqual([]);
    await expect(executeActionTool(openParams!.tools, "any_action")).rejects.toThrow(
      "cannot execute actions",
    );
    expect(session.sendUserInput).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          JSON.stringify("Could you help me build a detailed launch plan for Q4?"),
        ),
      }),
    );
    expect(session.close).toHaveBeenCalledOnce();
  });

  it("sends a portable output schema", () => {
    expect(validatePortableOutputSchema(CONVERSATION_TITLE_OUTPUT_SCHEMA)).toEqual([]);
  });

  it("uses the structured title, not reasoning in the text reply", async () => {
    // A real claude-haiku-5-5 reply: reasoning first, the name after a blank line.
    const session = rawResultSession(
      "Chinese message about Rome Cloud. Name in Chinese, 2-6 words-ish.\n\nRome Cloud 节点 API 设计",
      { title: "Rome Cloud 节点 API 设计" },
    );

    await expect(generatorFor(session).generate("rome cloud 开放一些 API")).resolves.toBe(
      "Rome Cloud 节点 API 设计",
    );
  });

  it("fails instead of using a text reply without a structured title", async () => {
    // A real claude-haiku-5-5 reply that labels the name with its language.
    const session = rawResultSession("Chinese: 轮换 input 占位提示文案");

    await expect(generatorFor(session).generate("input 的 placeholder")).rejects.toThrow(
      "no structured title",
    );
  });

  it("normalizes model formatting and keeps Unicode titles within 50 characters", () => {
    expect(normalizeConversationTitle("Title:  Weekly   meal\nplanning. ")).toBe(
      "Weekly meal planning",
    );
    const family = "👨‍👩‍👧";
    expect(normalizeConversationTitle(family.repeat(60))).toBe(`${family.repeat(49)}…`);
    expect(conversationTitleLength(normalizeConversationTitle(family.repeat(60)) ?? "")).toBe(50);
  });

  it("cuts a long title on the last space near the cut, and mid-word only without one", () => {
    expect(clipConversationTitle("Plan a launch")).toBe("Plan a launch");
    expect(
      clipConversationTitle("Research the best heat pump installers near Somerville Massachusetts"),
    ).toBe("Research the best heat pump installers near…");
    // A space too far back from the cut would throw away most of the title.
    expect(clipConversationTitle(`Fix ${"x".repeat(60)}`)).toBe(`Fix ${"x".repeat(45)}…`);
    expect(clipConversationTitle("查".repeat(60))).toBe(`${"查".repeat(49)}…`);
  });

  it("provides a readable first-message fallback when title generation fails", () => {
    expect(normalizeConversationTitle("  Plan   a launch\nfor Q4  ")).toBe("Plan a launch for Q4");
  });

  it("bounds the first-message text sent to the title model", async () => {
    const session = resultSession("Bounded title");
    const provider: ModelProvider = {
      id: "mock",
      builtinTools: new Set(),
      openSession: rs.fn(async () => session),
    };
    const modelResolver: ModelResolver = {
      resolve: rs.fn(async () => ({ modelProvider: provider, model: "small-model" })),
    };
    const firstMessage = `${"a".repeat(CONVERSATION_TITLE_INPUT_MAX_LENGTH)}SHOULD_NOT_APPEAR`;

    await createConversationTitleGenerator(modelResolver).generate(firstMessage);

    expect(session.sendUserInput).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          JSON.stringify(`${"a".repeat(CONVERSATION_TITLE_INPUT_MAX_LENGTH - 1)}…`),
        ),
      }),
    );
    expect(rs.mocked(session.sendUserInput).mock.calls[0]?.[0].text).not.toContain(
      "SHOULD_NOT_APPEAR",
    );
  });

  it("closes a model session that opens after the generation timeout", async () => {
    rs.useFakeTimers();
    try {
      const session = resultSession("Too late");
      let resolveOpen!: (session: ModelSession) => void;
      const openSession = rs.fn(
        () =>
          new Promise<ModelSession>((resolve) => {
            resolveOpen = resolve;
          }),
      );
      const provider: ModelProvider = {
        id: "mock",
        builtinTools: new Set(),
        openSession,
      };
      const modelResolver: ModelResolver = {
        resolve: rs.fn(async () => ({ modelProvider: provider, model: "small-model" })),
      };
      const pending = createConversationTitleGenerator(modelResolver, { timeoutMs: 10 }).generate(
        "Name this chat",
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(openSession).toHaveBeenCalledOnce();

      const rejection = expect(pending).rejects.toThrow("timed out");
      await rs.advanceTimersByTimeAsync(10);
      await rejection;

      resolveOpen(session);
      await rs.waitFor(() => expect(session.close).toHaveBeenCalledOnce());
      expect(session.sendUserInput).not.toHaveBeenCalled();
    } finally {
      rs.useRealTimers();
    }
  });
});
