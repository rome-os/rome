import { describe, expect, it, rs } from "@rstest/core";
import type { ModelResolver } from "../agent/index.js";
import type { ModelProvider, ModelSession, ModelSessionParams } from "../core/agent-runner.js";
import { validatePortableOutputSchema } from "../lib/output-schema-validator.js";
import { createOverSpeechJudge } from "./over-speech.js";

/** A session that never answers its question. */
function silent(): ModelSession {
  return {
    providerId: "mock",
    model: "small-model",
    events: (async function* () {
      await new Promise(() => {});
    })(),
    sendUserInput: rs.fn(async () => undefined),
    interrupt: rs.fn(async () => undefined),
    close: rs.fn(async () => undefined),
  };
}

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

function judgeWith(sessions: (ModelSession | Error)[], questionMs?: number) {
  const opened: ModelSessionParams[] = [];
  const provider: ModelProvider = {
    id: "mock",
    builtinTools: new Set(),
    openSession: rs.fn(async (params) => {
      opened.push(params);
      const session = sessions.shift();
      if (!session) throw new Error("no session left");
      if (session instanceof Error) throw session;
      return session;
    }),
  };
  const modelResolver: ModelResolver = {
    resolve: rs.fn(async () => ({ modelProvider: provider, model: "small-model" })),
  };
  return {
    judge: createOverSpeechJudge(modelResolver, questionMs ? { questionMs } : {}),
    opened,
    modelResolver,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("over-speech judge", () => {
  it("asks a small model, in a fresh session opened ahead, what words said over Rome mean", async () => {
    const first = answering({ verdict: "backchannel" });
    const second = answering({ verdict: "interrupt" });
    const { judge, opened, modelResolver } = judgeWith([first, second, answering({})]);
    // The first session opens with the judge, before any question.
    await tick();
    expect(opened).toHaveLength(1);
    expect(modelResolver.resolve).toHaveBeenCalledWith({ kind: "tier", tier: "small" });
    expect(opened[0]).toMatchObject({
      config: { model: "small-model", builtinTools: [], maxTurns: 1, reasoningEffort: "low" },
      thread: { kind: "new" },
    });
    expect(validatePortableOutputSchema(opened[0]?.config.outputSchema)).toEqual([]);
    // An answer to Rome's question takes the turn, however short.
    expect(opened[0]?.config.systemPrompt).toContain("An answer to a question Rome asked");
    // Rome answers while the agent works too, not only while it speaks.
    expect(opened[0]?.config.systemPrompt).toContain("working on their request");
    expect(opened[0]?.tools.listTools("subagents")).toEqual([]);

    await expect(judge.judge("嗯", ["从前有座山。"], false)).resolves.toBe("backchannel");
    expect(first.sendUserInput).toHaveBeenCalledWith(
      expect.objectContaining({
        text: JSON.stringify({ rome_is_saying: "从前有座山。", they_said: "嗯", finished: false }),
      }),
    );
    expect(first.close).toHaveBeenCalledOnce();
    await expect(judge.judge("等一下", ["从前有座山。"], true)).resolves.toBe("interrupt");
    expect(second.close).toHaveBeenCalledOnce();
    judge.close();
  });

  it("rejects without a verdict, and once closed", async () => {
    const spare = answering({ verdict: "unsure" });
    const { judge } = judgeWith([answering({ verdict: "maybe" }), spare]);
    await expect(judge.judge("OK", [], true)).rejects.toThrow("no verdict");
    judge.close();
    await tick();
    // The session opened ahead is let go.
    expect(spare.close).toHaveBeenCalledOnce();
    await expect(judge.judge("OK", [], true)).rejects.toThrow("closed");
  });

  it("opens a new session for the next question when the one opened ahead failed", async () => {
    const { judge } = judgeWith([
      new Error("provider hiccup"),
      answering({ verdict: "backchannel" }),
      answering({}),
    ]);
    await expect(judge.judge("嗯", [], false)).rejects.toThrow("provider hiccup");
    await expect(judge.judge("嗯", [], true)).resolves.toBe("backchannel");
    judge.close();
  });

  it("stops a question that takes too long, and the next question does not wait for it", async () => {
    const stuck = silent();
    const { judge } = judgeWith([stuck, answering({ verdict: "backchannel" }), answering({})], 20);
    await expect(judge.judge("嗯", [], false)).rejects.toThrow("ran out of time");
    expect(stuck.interrupt).toHaveBeenCalledOnce();
    await tick();
    expect(stuck.close).toHaveBeenCalledOnce();
    await expect(judge.judge("嗯", [], true)).resolves.toBe("backchannel");
    judge.close();
  });

  it("closes the session answering a question when the judge closes", async () => {
    const stuck = silent();
    const { judge } = judgeWith([stuck, answering({})], 10_000);
    const asked = judge.judge("嗯", [], false);
    asked.catch(() => undefined);
    await tick();
    await tick();
    judge.close();
    expect(stuck.close).toHaveBeenCalled();
  });
});
