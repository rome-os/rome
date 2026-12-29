import { describe, expect, it } from "@rstest/core";
import { followingSelection, selectionOfStrength, strengthOfSelection } from "./model-strength.js";

describe("selectionOfStrength", () => {
  it("names Sonnet and Opus on Claude", () => {
    expect(selectionOfStrength("anthropic", "fast")).toBe("anthropic/claude-sonnet-5-6");
    expect(selectionOfStrength("anthropic", "strong")).toBe("anthropic/claude-opus-5-6[1m]");
  });

  it("names Sol and Astra on Codex, then the next Sol, then Terra for what the account may not use", () => {
    const all = { loggedIn: true };
    expect(selectionOfStrength("openai", "fast", all)).toBe("openai/gpt-6.2-sol");
    expect(selectionOfStrength("openai", "fast")).toBe("openai/gpt-6.2-sol");
    expect(selectionOfStrength("openai", "strong", all)).toBe("openai/gpt-6.3-astra");
    expect(selectionOfStrength("openai", "strong")).toBe("openai/gpt-6.3-astra");
    const noAstra = { loggedIn: true, modelsDenied: ["gpt-6.3-astra"] };
    expect(selectionOfStrength("openai", "strong", noAstra)).toBe("openai/gpt-6.2-sol");
    const noNewSol = { loggedIn: true, modelsDenied: ["gpt-6.3-astra", "gpt-6.2-sol"] };
    expect(selectionOfStrength("openai", "strong", noNewSol)).toBe("openai/gpt-6.1-sol");
    expect(selectionOfStrength("openai", "fast", noNewSol)).toBe("openai/gpt-6.1-sol");
    const denied = {
      loggedIn: true,
      modelsDenied: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"],
    };
    expect(selectionOfStrength("openai", "fast", denied)).toBe("openai/gpt-5.6-terra");
    expect(selectionOfStrength("openai", "strong", denied)).toBe("openai/gpt-5.6-terra");
  });
});

describe("strengthOfSelection", () => {
  it("moves a fast chat between Sonnet and Sol, and a strong one between Opus and Astra", () => {
    const all = { loggedIn: true };
    expect(followingSelection("openai/gpt-6.2-sol", "anthropic", all)).toBe(
      "anthropic/claude-sonnet-5-6",
    );
    expect(followingSelection("anthropic/claude-sonnet-5-5", "openai", all)).toBe(
      "openai/gpt-6.2-sol",
    );
    expect(followingSelection("openai/gpt-6.3-astra", "anthropic", all)).toBe(
      "anthropic/claude-opus-5-6[1m]",
    );
    // Where the plan withholds Astra, Sol is the strong model, and stays strong.
    const noAstra = { loggedIn: true, modelsDenied: ["gpt-6.3-astra"] };
    expect(strengthOfSelection("openai/gpt-6.2-sol", noAstra)).toBe("strong");
    expect(followingSelection("openai/gpt-6.2-sol", "anthropic", noAstra)).toBe(
      "anthropic/claude-opus-5-6[1m]",
    );
  });

  it("moves a chat that follows the default off a model the account may not use", () => {
    const free = {
      loggedIn: true,
      modelsDenied: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra"],
    };
    expect(followingSelection("openai/gpt-6.1-sol", "openai", free)).toBe("openai/gpt-5.6-terra");
    expect(followingSelection("openai/gpt-6.1-sol", "openai", { loggedIn: true })).toBe(
      "openai/gpt-6.1-sol",
    );
    // The gateway decides what Rome credits run, not the plan.
    expect(followingSelection("openai/gpt-6.1-sol", "rome_credits", free)).toBe(
      "openai/gpt-6.1-sol",
    );
  });

  it("counts Terra as strong where the plan withholds Astra and Sol, so a strong chat stays strong", () => {
    const neither = {
      loggedIn: true,
      modelsDenied: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol"],
    };
    expect(strengthOfSelection("openai/gpt-5.6-terra", neither)).toBe("strong");
    expect(followingSelection("openai/gpt-5.6-terra", "anthropic", neither)).toBe(
      "anthropic/claude-opus-5-6[1m]",
    );
    // Where Astra or Sol runs, Terra is the quick fallback.
    const noSol = { loggedIn: true, modelsDenied: ["gpt-6.2-sol", "gpt-6.1-sol"] };
    expect(strengthOfSelection("openai/gpt-5.6-terra", noSol)).toBe("fast");
    expect(strengthOfSelection("openai/gpt-5.6-terra", { loggedIn: true })).toBe("fast");
    expect(strengthOfSelection("openai/gpt-5.6-terra")).toBe("fast");
  });
});
