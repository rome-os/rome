import { describe, expect, it } from "@rstest/core";
import { canRunModel, modelFamily, runnableLargeModelOptions } from "./chat-constants";

const signedIn = (anthropic: boolean, openai: boolean, rome_credits: boolean) => ({
  anthropic,
  openai,
  rome_credits,
});

describe("runnable models", () => {
  it("knows the provider family of a model id", () => {
    expect(modelFamily("anthropic/claude-opus-5-5[1m]")).toBe("anthropic");
    expect(modelFamily("openai/gpt-6.3-astra")).toBe("openai");
    expect(modelFamily("auto")).toBeNull();
    expect(modelFamily("claude-opus-5-5[1m]")).toBe("anthropic");
    expect(modelFamily("gpt-6.1-sol")).toBe("openai");
    expect(modelFamily("claude-future-model")).toBe("anthropic");
  });

  it("runs ChatGPT models on a ChatGPT sign-in or on Rome credits", () => {
    expect(canRunModel("openai/gpt-6.3-astra", signedIn(true, false, false))).toBe(false);
    expect(canRunModel("openai/gpt-6.3-astra", signedIn(false, true, false))).toBe(true);
    expect(canRunModel("openai/gpt-6.3-astra", signedIn(false, false, true))).toBe(true);
    expect(canRunModel("anthropic/claude-opus-5-6[1m]", signedIn(false, true, true))).toBe(false);
    expect(canRunModel("auto", signedIn(false, false, false))).toBe(true);
  });

  it("can name a saved OpenCode model without offering it on another login", () => {
    const id = "opencode/google/gemini-3.8-flash";
    expect(canRunModel(id, null)).toBe(false);
    expect(canRunModel(id, signedIn(true, true, true))).toBe(false);
    expect(runnableLargeModelOptions(null, id).map((option) => option.id)).toContain(id);
    expect(runnableLargeModelOptions(null, "auto").map((option) => option.id)).not.toContain(id);
    const draft = runnableLargeModelOptions(null, "auto", [id]);
    expect(
      draft.filter((option) => option.providerId === "opencode").map((option) => option.id),
    ).toEqual([id]);
  });

  it("hides nothing while the sign-ins are unknown", () => {
    expect(canRunModel("anthropic/claude-opus-5-6[1m]", null)).toBe(true);
  });

  it("offers signed-in providers' models and keeps the chat's own pick", () => {
    const ids = runnableLargeModelOptions(signedIn(true, false, false), "openai/gpt-6-luna").map(
      (option) => option.id,
    );
    expect(ids).toContain("auto");
    expect(ids).toContain("anthropic/claude-opus-5-5[1m]");
    expect(ids).toContain("openai/gpt-6-luna");
    expect(ids).not.toContain("openai/gpt-6.3-astra");
  });

  it("leaves out models the ChatGPT plan does not serve, except the chat's own pick", () => {
    const ids = (selected: string) =>
      runnableLargeModelOptions(signedIn(false, true, false), selected, undefined, [
        "openai/gpt-6.3-astra",
        "openai/gpt-6.2-sol",
      ]).map((option) => option.id);
    expect(ids("auto")).not.toContain("openai/gpt-6.3-astra");
    expect(ids("auto")).toContain("openai/gpt-5.6-terra");
    expect(ids("openai/gpt-6.3-astra")).toContain("openai/gpt-6.3-astra");
  });
});

it("keeps historical notification families without rewriting their execution IDs", () => {
  expect(modelFamily("gpt-5.5")).toBe("openai");
  expect(modelFamily("claude-sonnet-4-6")).toBe("anthropic");
  expect(modelFamily("opaque-vendor-model")).toBeNull();
});
