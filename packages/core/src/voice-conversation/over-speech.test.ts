import { describe, expect, it, rs } from "@rstest/core";
import type { ModelResolver } from "../agent/index.js";
import type { ModelProvider, ModelSession, ModelSessionParams } from "../core/agent-runner.js";
import { validatePortableOutputSchema } from "../lib/output-schema-validator.js";
import { createOverSpeechJudge } from "./over-speech.js";

/** A session that answers its question with `structuredOutput`. */
function answering(structuredOutput: unknown): ModelSession {
  return {
    providerId: "mock",
    model: "small-model",
    events: (async function* () {
      yield { type: "result" as const, content: "", structuredOutput, reasoningEffort: "low" };
    })(),
    sendUserInput: rs.fn(async () => undefined),
    interrupt: rs.fn(async () => undefined),
    close: rs.fn(async () => undefined),
  };
}

function judgeWith(sessions: ModelSession[]) {
  const opened: ModelSessionParams[] = [];
  const provider: ModelProvider = {
    id: "mock",
    builtinTools: new Set(),
    openSession: rs.fn(async (params) => {
      opened.push(params);
      const session = sessions.shift();
      if (!session) throw new Error("no session left");
      return session;
    }),
  };
  const modelResolver: ModelResolver = {
    resolve: rs.fn(async () => ({ modelProvider: provider, model: "small-model" })),
  };
  return { judge: createOverSpeechJudge(modelResolver), opened, modelResolver };
}

describe("over-speech judge", () => {
  it("asks a small model, in a fresh session opened ahead, what words said over Rome mean", async () => {
    const first = answering({ verdict: "backchannel" });
    const second = answering({ verdict: "interrupt" });
    const { judge, opened, modelResolver } = judgeWith([first, second, answering({})]);
    // The first session opens with the judge, before any question.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(opened).toHaveLength(1);
    expect(modelResolver.resolve).toHaveBeenCalledWith({ kind: "tier", tier: "small" });
    expect(opened[0]).toMatchObject({
      config: { model: "small-model", builtinTools: [], maxTurns: 1, reasoningEffort: "low" },
      thread: { kind: "new" },
    });
    expect(validatePortableOutputSchema(opened[0]?.config.outputSchema)).toEqual([]);
    expect(opened[0]?.tools.listTools("subagents")).toEqual([]);

    await expect(judge.judge("嗯", ["从前有座山。"])).resolves.toBe("backchannel");
    expect(first.sendUserInput).toHaveBeenCalledWith(
      expect.objectContaining({
        text: JSON.stringify({ rome_is_saying: "从前有座山。", they_said: "嗯" }),
      }),
    );
    expect(first.close).toHaveBeenCalledOnce();
    await expect(judge.judge("等一下", ["从前有座山。"])).resolves.toBe("interrupt");
    expect(second.close).toHaveBeenCalledOnce();
    judge.close();
  });

  it("rejects without a verdict, and once closed", async () => {
    const spare = answering({ verdict: "unsure" });
    const { judge } = judgeWith([answering({ verdict: "maybe" }), spare]);
    await expect(judge.judge("OK", [])).rejects.toThrow("no verdict");
    judge.close();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The session opened ahead is let go.
    expect(spare.close).toHaveBeenCalledOnce();
    await expect(judge.judge("OK", [])).rejects.toThrow("closed");
  });
});
