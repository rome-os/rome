import { describe, expect, it } from "@rstest/core";
import { MODEL_SELECTIONS } from "../../domain/model-selection.js";
import { buildAgentAccounting, calculateImpliedCostUsd } from "./provider-accounting.js";

describe("provider-accounting", () => {
  // An OpenCode candidate has no fixed price across upstream services.
  // Never show a cost inferred from another provider's rate table.
  it.each(Object.values(MODEL_SELECTIONS))("prices selectable model $id ($providerId $model)", ({
    providerId,
    model,
  }) => {
    const cost = calculateImpliedCostUsd(providerId, model, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    if (providerId === "opencode") expect(cost).toBeUndefined();
    else expect(cost).toBeGreaterThan(0);
  });

  it("calculates Anthropic Fable 5.1 costs using cache read and 5-minute cache write rates", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-fable-5-1[1m]", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(72.75);
  });

  it("uses Anthropic Fable 5.1 1-hour cache write pricing when reported by usage metadata", () => {
    const accounting = buildAgentAccounting({
      provider: "anthropic",
      model: "claude-fable-5-1[1m]",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 1_000_000,
      },
      rawUsage: {
        cache_write_ttl_seconds: 3600,
      },
    });

    expect(accounting.costUsd).toBeCloseTo(20);
  });

  it("keeps the Fable 5 cache read rate for sessions recorded on the legacy model", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-fable-5[1m]", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(73.5);
  });

  it("prices Anthropic Sonnet 5 at its standard $2/$10 with cache reads at 0.1x", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-sonnet-5", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(14.7);
  });

  it("prices Anthropic Fable 5.2 at $8/$40 with cache reads at 0.025x", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-fable-5-2", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(58.2);
  });

  it.each([
    "claude-opus-5-6",
    "claude-opus-5-5[1m]",
  ])("prices Anthropic %s at $4/$20 with cache reads at 0.05x", (model) => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", model, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(29.2);
  });

  it.each([
    "claude-sonnet-5-6",
    "claude-sonnet-5-5",
  ])("prices Anthropic %s at $2/$10 with cache reads at $0.10 and 5-minute writes at 1.25x", (model) => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", model, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(14.6);
  });

  it("prices Anthropic Haiku 5.5 at its base tier of $0.10/$0.50 with cache reads at 0.1x and 5-minute writes at 1.25x", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-haiku-5-5", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(0.735);
  });

  it("matches model aliases with dated suffixes", () => {
    const accounting = buildAgentAccounting({
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    });

    expect(accounting.costUsd).toBeCloseTo(6);
  });

  it("supports future provider-specific cache write durations via raw usage metadata", () => {
    const accounting = buildAgentAccounting({
      provider: "anthropic",
      model: "claude-opus-4-6[1m]",
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 1_000_000,
      },
      rawUsage: {
        cache_write_ttl_seconds: 3600,
      },
    });

    expect(accounting.costUsd).toBeCloseTo(10);
  });

  it("accounts for the alternate Opus 4-8 1m model id", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-opus-4-8[1m]", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    expect(impliedCostUsd).toBeCloseTo(30);
  });

  it("accounts for the Opus 5 1m model id at Opus rates", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "claude-opus-5[1m]", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    expect(impliedCostUsd).toBeCloseTo(30);
  });

  it("calculates Meta Muse Spark costs using provider-supplied rates", () => {
    const impliedCostUsd = calculateImpliedCostUsd("anthropic", "muse-spark-1.1", {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    });

    expect(impliedCostUsd).toBeCloseTo(6.9);
  });

  it("calculates OpenAI GPT-5.4 and GPT-5.5 costs using official standard rates", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    };

    expect(calculateImpliedCostUsd("openai", "gpt-5.5:high", usage)).toBeCloseTo(35.5);
    expect(calculateImpliedCostUsd("openai", "gpt-5.5:medium", usage)).toBeCloseTo(35.5);
    expect(calculateImpliedCostUsd("openai", "gpt-5.5:low", usage)).toBeCloseTo(35.5);
    expect(calculateImpliedCostUsd("openai", "gpt-5.4:high", usage)).toBeCloseTo(17.75);
    expect(calculateImpliedCostUsd("openai", "gpt-5.4-mini:medium", usage)).toBeCloseTo(5.325);
    expect(calculateImpliedCostUsd("openai", "gpt-5.4-2026-03-05:medium", usage)).toBeCloseTo(
      17.75,
    );
    expect(calculateImpliedCostUsd("openai", "gpt-5.4-mini-2026-03-17:medium", usage)).toBeCloseTo(
      5.325,
    );
  });

  it("prices GPT-6.3 Astra apart from GPT-6 Astra, with its discounted cache reads", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };

    // $8 in, $40 out, $0.40 cache read, $10 cache write.
    expect(calculateImpliedCostUsd("openai", "gpt-6.3-astra", usage)).toBeCloseTo(58.4);
    expect(calculateImpliedCostUsd("openai", "gpt-6.3-astra:high", usage)).toBeCloseTo(58.4);
    // Past 272K input tokens: $16 in, $60 out, $0.80 cache read, $20 cache write.
    expect(
      calculateImpliedCostUsd("openai", "gpt-6.3-astra", usage, { input_tokens: 272_001 }),
    ).toBeCloseTo(96.8);
  });

  it("calculates GPT-6 Astra costs with cache pricing", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };

    expect(calculateImpliedCostUsd("openai", "gpt-6-astra", usage)).toBeCloseTo(73.5);
    expect(calculateImpliedCostUsd("openai", "gpt-6-astra:high", usage)).toBeCloseTo(73.5);
  });

  it("applies the long-context input and output multipliers to GPT-6 Astra", () => {
    const impliedCostUsd = calculateImpliedCostUsd(
      "openai",
      "gpt-6-astra",
      {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      },
      { input_tokens: 272_001 },
    );

    expect(impliedCostUsd).toBeCloseTo(122);
  });

  it("calculates GPT-5.6 Sol, Terra, and Luna costs with cache pricing", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };

    expect(calculateImpliedCostUsd("openai", "gpt-5.6-sol", usage)).toBeCloseTo(41.75);
    expect(calculateImpliedCostUsd("openai", "gpt-5.6", usage)).toBeCloseTo(41.75);
    expect(calculateImpliedCostUsd("openai", "gpt-5.6-terra", usage)).toBeCloseTo(20.875);
    expect(calculateImpliedCostUsd("openai", "gpt-5.6-luna", usage)).toBeCloseTo(8.35);
  });

  it("calculates GPT-6 Sol and Luna costs using their published rates", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };

    expect(calculateImpliedCostUsd("openai", "gpt-6-sol", usage)).toBeCloseTo(14.7);
    expect(calculateImpliedCostUsd("openai", "gpt-6-luna", usage)).toBeCloseTo(0.735);
  });

  it("applies long-context pricing to GPT-6 Sol and Luna", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };
    const rawUsage = { input_tokens: 272_001 };

    expect(calculateImpliedCostUsd("openai", "gpt-6-sol", usage, rawUsage)).toBeCloseTo(24.4);
    expect(calculateImpliedCostUsd("openai", "gpt-6-luna", usage, rawUsage)).toBeCloseTo(1.22);
  });

  it("prices GPT-6.1 Sol with its halved cache-read rate", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };

    expect(calculateImpliedCostUsd("openai", "gpt-6.1-sol", usage)).toBeCloseTo(14.6);
    expect(calculateImpliedCostUsd("openai", "gpt-6.1-sol:high", usage)).toBeCloseTo(14.6);
    expect(calculateImpliedCostUsd("openai", "gpt-6.1-sol-2026-09-29", usage)).toBeCloseTo(14.6);
    expect(
      calculateImpliedCostUsd("openai", "gpt-6.1-sol", usage, { input_tokens: 272_001 }),
    ).toBeCloseTo(24.2);
  });

  it("prices GPT-6.2 Sol like GPT-6.1 Sol, and GPT-6.1 Terra at half of it", () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
    };

    expect(calculateImpliedCostUsd("openai", "gpt-6.2-sol", usage)).toBeCloseTo(14.6);
    expect(
      calculateImpliedCostUsd("openai", "gpt-6.2-sol", usage, { input_tokens: 272_001 }),
    ).toBeCloseTo(24.2);
    expect(calculateImpliedCostUsd("openai", "gpt-6.1-terra", usage)).toBeCloseTo(7.3);
    expect(
      calculateImpliedCostUsd("openai", "gpt-6.1-terra", usage, { input_tokens: 272_001 }),
    ).toBeCloseTo(12.1);
  });

  it("applies GPT-5.6 long-context input and output multipliers", () => {
    const impliedCostUsd = calculateImpliedCostUsd(
      "openai",
      "gpt-5.6-sol",
      {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
      },
      { input_tokens: 272_001 },
    );

    expect(impliedCostUsd).toBeCloseTo(68.5);
  });

  it("preserves provider-reported live context usage separately from token accounting", () => {
    const accounting = buildAgentAccounting({
      provider: "anthropic",
      model: "claude-opus-4-6[1m]",
      usage: {
        inputTokens: 3,
        outputTokens: 4,
        cacheReadTokens: 30_000,
        cacheWriteTokens: 0,
      },
      context: {
        usedTokens: 10_000,
        windowTokens: 1_000_000,
        remainingTokens: 990_000,
      },
    });

    expect(accounting.context).toEqual({
      usedTokens: 10_000,
      windowTokens: 1_000_000,
      remainingTokens: 990_000,
    });
  });
});
