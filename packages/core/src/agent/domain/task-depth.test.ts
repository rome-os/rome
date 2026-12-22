import { describe, expect, it } from "@rstest/core";
import { readTaskDepthOverrides, selectionOfDepth } from "./task-depth.js";

describe("selectionOfDepth", () => {
  it("runs Sonnet at medium, then Opus at medium and at high on Claude", () => {
    expect(selectionOfDepth("anthropic", "quick")).toEqual({
      model: "anthropic/claude-sonnet-5-6",
      effort: "medium",
    });
    expect(selectionOfDepth("anthropic", "standard")).toEqual({
      model: "anthropic/claude-opus-5-6[1m]",
      effort: "medium",
    });
    expect(selectionOfDepth("anthropic", "deep")).toEqual({
      model: "anthropic/claude-opus-5-6[1m]",
      effort: "high",
    });
  });

  it("runs Codex's medium-tier model for quick, and falls down each list", () => {
    const all = () => true;
    expect(selectionOfDepth("openai", "quick", all).model).toBe("openai/gpt-6.2-sol");
    expect(selectionOfDepth("openai", "deep", all).model).toBe("openai/gpt-6.3-astra");
    const plus = (model: string) =>
      !["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol"].includes(model);
    expect(selectionOfDepth("openai", "quick", plus).model).toBe("openai/gpt-5.6-terra");
    expect(selectionOfDepth("openai", "standard", plus).model).toBe("openai/gpt-5.6-terra");
  });

  it("takes the guardian's own model and effort over Rome's", () => {
    const overrides = readTaskDepthOverrides({
      openai: { quick: { model: "openai/gpt-6-luna" }, deep: { effort: "medium" } },
    });
    expect(selectionOfDepth("openai", "quick", undefined, overrides)).toEqual({
      model: "openai/gpt-6-luna",
      effort: "medium",
    });
    expect(selectionOfDepth("openai", "deep", undefined, overrides)).toEqual({
      model: "openai/gpt-6.3-astra",
      effort: "medium",
    });
  });
});

describe("selectionOfDepth with an override the login may not run", () => {
  it("falls back to Rome's list", () => {
    const overrides = readTaskDepthOverrides({ openai: { quick: { model: "openai/gpt-6-luna" } } });
    const noLuna = (model: string) => model !== "gpt-6-luna";
    expect(selectionOfDepth("openai", "quick", noLuna, overrides).model).toBe("openai/gpt-6.2-sol");
  });
});

describe("readTaskDepthOverrides", () => {
  it("drops what is malformed, unknown or on another provider", () => {
    expect(
      readTaskDepthOverrides({
        anthropic: {
          quick: { model: "openai/gpt-6-luna", effort: "max" },
          standard: { effort: "low" },
          huge: { effort: "low" },
        },
        openai: "x",
      }),
    ).toEqual({ anthropic: { standard: { effort: "low" } } });
    expect(readTaskDepthOverrides(null)).toEqual({});
  });
});

describe("readTaskDepthOverrides with a retired model", () => {
  it("reads a retired model as its successor, keeps the effort, and still rejects another provider's", () => {
    const overrides = readTaskDepthOverrides({
      openai: {
        quick: { model: "openai/gpt-5.6-luna", effort: "low" },
        deep: { model: "anthropic/claude-opus-4-8[1m]" },
      },
      anthropic: { deep: { model: "anthropic/claude-opus-4-8[1m]", effort: "high" } },
    });
    expect(overrides.openai?.quick).toEqual({ model: "openai/gpt-6-luna", effort: "low" });
    expect(overrides.openai?.deep).toBeUndefined();
    expect(overrides.anthropic?.deep).toEqual({
      model: "anthropic/claude-opus-5-6[1m]",
      effort: "high",
    });
    expect(selectionOfDepth("openai", "quick", () => true, overrides).model).toBe(
      "openai/gpt-6-luna",
    );
  });
});
