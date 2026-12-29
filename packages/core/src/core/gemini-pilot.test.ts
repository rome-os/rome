import { expect, it } from "@rstest/core";
import { geminiReply } from "./gemini-pilot.js";

const response = {
  modelVersion: "gemini-3.8-flash",
  usageMetadata: {
    promptTokenCount: 15,
    totalTokenCount: 24,
    cachedContentTokenCount: 2,
    thoughtsTokenCount: 6,
  },
};
const content = { role: "model", parts: [{ thought: true, text: "hidden" }, { text: "visible" }] };

it.each([
  [{ finishReason: "STOP", content }, "stop", "visible"],
  [{ finishReason: "MAX_TOKENS", content }, "length", "visible"],
  [{ finishReason: "MAX_TOKENS" }, "length", ""],
  [{ finishReason: "MAX_TOKENS", content: { role: "model" } }, "length", ""],
  [{ finishReason: "SAFETY", content }, "content_filter", ""],
  [undefined, "content_filter", ""],
] as const)("preserves reported usage for %j without disclosing thoughts or filtered text", (candidate, reason, text) => {
  const stream = geminiReply({
    ...response,
    ...(candidate ? { candidates: [candidate] } : { promptFeedback: { blockReason: "SAFETY" } }),
  });
  const [first, final, end] = stream.split("\n\n");
  expect(JSON.parse(first.slice(6)).choices[0].delta.content).toBe(text);
  expect(JSON.parse(final.slice(6))).toMatchObject({
    choices: [{ finish_reason: reason }],
    usage: {
      prompt_tokens: 15,
      completion_tokens: 9,
      total_tokens: 24,
      completion_tokens_details: { reasoning_tokens: 6 },
      prompt_tokens_details: { cached_tokens: 2 },
    },
  });
  expect(end).toBe("data: [DONE]");
});

it("does not accept another model or impossible usage", () => {
  expect(() => geminiReply({ ...response, modelVersion: "other" })).toThrow();
  expect(() =>
    geminiReply({ ...response, usageMetadata: { promptTokenCount: 15, totalTokenCount: 14 } }),
  ).toThrow();
});
