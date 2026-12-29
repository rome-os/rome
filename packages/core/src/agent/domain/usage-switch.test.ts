import { expect, it } from "@rstest/core";
import type { ModelAccountReports, ModelAccountReport } from "./model-account-report.js";
import { sameProviderTarget } from "./usage-switch.js";

const FRONTIER_DENIED = ["gpt-6.1-sol", "gpt-6-luna"];

function available(account: ModelAccountReport["account"] = { loggedIn: true }) {
  return { state: "available", account } as const satisfies ModelAccountReport;
}

function atLimit(account: ModelAccountReport["account"] = { loggedIn: true }) {
  return {
    state: "usage_limit_reached",
    usageLimitUntil: new Date(Date.now() + 3_600_000).toISOString(),
    account,
  } as const satisfies ModelAccountReport;
}

it("does not move a model onto ChatGPT credits", () => {
  const raw: ModelAccountReports = { openai: { ...available(), requiresChatgptCredits: true } };
  expect(sameProviderTarget(raw, "openai", "gpt-6.1-sol")).toBeNull();
});

it.each([
  ["anthropic", "claude-sonnet-5-6", "anthropic/claude-opus-5-6[1m]"],
  ["anthropic", "claude-sonnet-5-5", "anthropic/claude-opus-5-6[1m]"],
  ["anthropic", "claude-opus-5-6[1m]", "anthropic/claude-sonnet-5-6"],
  // Fable's weekly limit is its own, so Opus has room left.
  ["anthropic", "claude-fable-5-2[1m]", "anthropic/claude-opus-5-6[1m]"],
  ["anthropic", "claude-fable-5-1[1m]", "anthropic/claude-opus-5-6[1m]"],
  ["anthropic", "claude-haiku-5-5", "anthropic/claude-sonnet-5-6"],
  ["openai", "gpt-6-luna", "openai/gpt-5.6-terra"],
  ["openai", "gpt-5.6-terra", "openai/gpt-6-luna"],
  ["openai", "gpt-6.3-astra", "openai/gpt-6.2-sol"],
  ["openai", "gpt-6.2-sol", "openai/gpt-6.3-astra"],
  ["openai", "gpt-6.1-sol", "openai/gpt-6.3-astra"],
] as const)("keeps %s's thread from %s on %s", (provider, model, target) => {
  const raw: ModelAccountReports = { anthropic: available(), openai: available() };
  expect(sameProviderTarget(raw, provider, model)?.selectionId).toBe(target);
});

it("requires same-provider availability and model access", () => {
  const raw: ModelAccountReports = {
    anthropic: available(),
    openai: available({ loggedIn: true, modelsDenied: FRONTIER_DENIED }),
  };
  expect(sameProviderTarget(raw, "openai", "gpt-5.6-terra")).toBeNull();
  // Only with no Sol at all does Astra fall back to the small model.
  const noSol = { loggedIn: true, modelsDenied: ["gpt-6.2-sol", "gpt-6.1-sol"] };
  expect(
    sameProviderTarget({ ...raw, openai: available(noSol) }, "openai", "gpt-6.3-astra")
      ?.selectionId,
  ).toBe("openai/gpt-6-luna");
  expect(
    sameProviderTarget(
      { ...raw, openai: available({ loggedIn: true, modelsDenied: ["gpt-6.2-sol"] }) },
      "openai",
      "gpt-6.3-astra",
    )?.selectionId,
  ).toBe("openai/gpt-6.1-sol");
  // A restricted plan, which withholds Astra, every Sol and Luna, keeps Terra
  // for an owner's Sol, as the model card offers it.
  const restricted = {
    loggedIn: true,
    modelsDenied: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"],
  };
  expect(
    sameProviderTarget({ ...raw, openai: available(restricted) }, "openai", "gpt-6.2-sol")
      ?.selectionId,
  ).toBe("openai/gpt-5.6-terra");
  // The newer Terra is outside that plan too, and moves to the one it serves.
  const free = { loggedIn: true, modelsDenied: [...restricted.modelsDenied, "gpt-6.1-terra"] };
  const onFree = { ...raw, openai: available(free) };
  expect(sameProviderTarget(onFree, "openai", "gpt-6.1-terra")?.selectionId).toBe(
    "openai/gpt-5.6-terra",
  );
  expect(sameProviderTarget(onFree, "openai", "gpt-5.6-terra")).toBeNull();
  // On Rome credits the gateway's list decides.
  const served = (list: string[]) => (model: string) => list.includes(model);
  const all = { ...raw, openai: available() };
  expect(
    sameProviderTarget(all, "openai", "gpt-6.3-astra", served(["gpt-6.3-astra", "gpt-6.2-sol"]))
      ?.selectionId,
  ).toBe("openai/gpt-6.2-sol");
  expect(sameProviderTarget(all, "openai", "gpt-6.2-sol", served(["gpt-6.2-sol"]))).toBeNull();
  for (const claude of [
    { state: "unauthorized", account: { loggedIn: false } },
    { state: "expired", account: { loggedIn: false, needsReauth: true } },
    atLimit(),
    available({ loggedIn: true, usageLimited: false }),
  ] satisfies ModelAccountReport[]) {
    expect(
      sameProviderTarget({ ...raw, anthropic: claude }, "anthropic", "claude-sonnet"),
    ).toBeNull();
  }
});

it("never moves a Claude chat onto a model the provider refused to the login", () => {
  const raw: ModelAccountReports = {
    anthropic: available({
      loggedIn: true,
      modelsDenied: ["claude-sonnet-5-6", "claude-sonnet-5-5"],
    }),
  };
  expect(sameProviderTarget(raw, "anthropic", "claude-haiku-5-5")).toBeNull();
  expect(sameProviderTarget(raw, "anthropic", "claude-sonnet-5-5")?.selectionId).toBe(
    "anthropic/claude-opus-5-6[1m]",
  );
});

it("moves a Fable chat to Opus, else Sonnet, whether at its limit or refused", () => {
  const target = (...modelsDenied: string[]) =>
    sameProviderTarget(
      { anthropic: available({ loggedIn: true, modelsDenied }) },
      "anthropic",
      "claude-fable-5-2[1m]",
    )?.selectionId;
  expect(target("claude-fable-5-2")).toBe("anthropic/claude-opus-5-6[1m]");
  expect(target("claude-opus-5-6[1m]")).toBe("anthropic/claude-opus-5-5[1m]");
  expect(target("claude-opus-5-6[1m]", "claude-opus-5-5[1m]")).toBe("anthropic/claude-sonnet-5-6");
});

it("retries a refused Sonnet on the other Sonnet before Opus", () => {
  const anthropic = available({ loggedIn: true, modelsDenied: ["claude-sonnet-5-6"] });
  expect(sameProviderTarget({ anthropic }, "anthropic", "claude-sonnet-5-6")?.selectionId).toBe(
    "anthropic/claude-sonnet-5-5",
  );
});

it("switches from Sonnet to the newest Opus the login can run", () => {
  const target = (...modelsDenied: string[]) =>
    sameProviderTarget(
      { anthropic: available({ loggedIn: true, modelsDenied }) },
      "anthropic",
      "claude-sonnet-5-5",
    );
  expect(target("claude-opus-5-6[1m]")?.selectionId).toBe("anthropic/claude-opus-5-5[1m]");
  expect(target("claude-opus-5-6[1m]", "claude-opus-5-5[1m]")).toBeNull();
});

it("retries a refused Opus on another Opus before Sonnet, but not for a capacity limit", () => {
  const opus = "claude-opus-5-6[1m]";
  const previous = "claude-opus-5-5[1m]";
  const target = (...modelsDenied: string[]) =>
    sameProviderTarget(
      { anthropic: available({ loggedIn: true, modelsDenied }) },
      "anthropic",
      opus,
    )?.selectionId;
  expect(target()).toBe("anthropic/claude-sonnet-5-6");
  expect(target(opus)).toBe("anthropic/claude-opus-5-5[1m]");
  expect(target(opus, "claude-sonnet-5-6")).toBe("anthropic/claude-opus-5-5[1m]");
  expect(target(opus, previous)).toBe("anthropic/claude-sonnet-5-6");
  expect(target(opus, previous, "claude-sonnet-5-6")).toBe("anthropic/claude-sonnet-5-5");
  expect(target(opus, previous, "claude-sonnet-5-6", "claude-sonnet-5-5")).toBeUndefined();
});

it("skips a refused Opus version on retry when the tier omits the context suffix", () => {
  const model = "claude-opus-5-6";
  const anthropic = available({ loggedIn: true, modelsDenied: [model] });
  expect(sameProviderTarget({ anthropic }, "anthropic", model)?.selectionId).toBe(
    "anthropic/claude-opus-5-5[1m]",
  );
});
