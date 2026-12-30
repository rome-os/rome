import { describe, expect, it } from "@rstest/core";
import type { ModelAccountReport, ModelAccountReports } from "./model-account-report.js";
import type { CodexLogin } from "./model-login.js";
import {
  modelResolutionRequest,
  type ModelResolutionFacts,
  type ModelResolutionRequest,
  resolveModel,
} from "./model-resolution.js";

const available: ModelAccountReport = {
  state: "available",
  account: { loggedIn: true, usageLimited: false },
};
const unauthorized: ModelAccountReport = {
  state: "unauthorized",
  account: { loggedIn: false, usageLimited: false },
};
const limited: ModelAccountReport = {
  state: "usage_limit_reached",
  usageLimitUntil: "2026-11-07T12:00:00.000Z",
  account: { loggedIn: true, usageLimited: true },
};
const restricted: ModelAccountReport = {
  ...available,
  account: {
    ...available.account,
    modelsDenied: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"],
  },
};
const noAstra: ModelAccountReport = {
  ...available,
  account: { ...available.account, modelsDenied: ["gpt-6.3-astra"] },
};
const credits = (modelsServed: readonly string[] | null = null): CodexLogin => ({
  kind: "rome_credits",
  credentialId: "c",
  modelsServed,
});

const facts = (over: Partial<ModelResolutionFacts> = {}): ModelResolutionFacts => ({
  providers: ["anthropic", "openai"],
  reports: {},
  logins: {},
  ...over,
});
const large: ModelResolutionRequest = { kind: "tier", tier: "large" };
const medium: ModelResolutionRequest = { kind: "tier", tier: "medium" };
const small: ModelResolutionRequest = { kind: "tier", tier: "small" };
const reports = (
  openai?: ModelAccountReport,
  anthropic?: ModelAccountReport,
): ModelAccountReports => ({
  ...(openai ? { openai } : {}),
  ...(anthropic ? { anthropic } : {}),
});

describe("resolveModel", () => {
  it("requires a registered adapter and the exact ready candidate outside Rome credits", () => {
    const model = "google-ai-plan/gemini-4-neon";
    const selection = "opencode/google-ai-plan/gemini-4-neon";
    const pin = { providerId: "opencode", model } as const;
    const ready = new Set([model, "unknown"]);
    const registered = facts({
      providers: ["anthropic", "openai", "opencode"],
      defaultProvider: "openai",
      openCodeModels: ready,
    });
    const agent = { tier: "large" } as const;
    const ask = modelResolutionRequest(selection, undefined, agent);
    const gpt = { providerId: "openai", model: "gpt-6-luna" } as const;
    expect(() => modelResolutionRequest(selection, gpt, agent)).toThrow("new chat");
    expect(() => modelResolutionRequest("openai/gpt-6-luna", pin, agent)).toThrow("new chat");
    expect(resolveModel(ask, registered)).toEqual({ ok: true, ...pin });
    expect(resolveModel(modelResolutionRequest(undefined, pin, agent), registered)).toEqual({
      ok: true,
      ...pin,
    });
    for (const blocked of [
      facts({ openCodeModels: ready }),
      { ...registered, openCodeModels: undefined },
      { ...registered, defaultProvider: "rome_credits" as const },
    ])
      expect(resolveModel(ask, blocked).ok).toBe(false);
    const denied: ModelResolutionRequest[] = [
      { kind: "exact", providerId: "opencode", model: "unknown" },
      { kind: "tier", providerId: "opencode", tier: "large" },
      modelResolutionRequest(selection, undefined, agent, true, "openai"),
    ];
    for (const request of denied) expect(resolveModel(request, registered).ok).toBe(false);
    ready.delete(model);
    expect(resolveModel(ask, registered).ok).toBe(false);
    for (const id of [undefined, "anthropic/claude-sonnet-5-5", "openai/gpt-6-luna"] as const) {
      const request = modelResolutionRequest(id, undefined, agent);
      expect(resolveModel(request, registered)).toEqual(
        resolveModel(request, facts({ defaultProvider: "openai" })),
      );
    }
  });

  it.each([
    [available, "anthropic"],
    [limited, "openai"],
    [unauthorized, "openai"],
  ] as const)("uses ChatGPT credits after Claude capacity (%s)", (claude, providerId) => {
    const codex: ModelAccountReport = { ...available, requiresChatgptCredits: true };
    expect(resolveModel(large, facts({ reports: reports(codex, claude) }))).toMatchObject({
      ok: true,
      providerId,
    });
  });

  it("keeps explicit and provider-restricted GPT requests on allowed ChatGPT credits", () => {
    const given = facts({
      reports: reports({ ...available, requiresChatgptCredits: true }, available),
    });
    for (const request of [
      { kind: "exact", providerId: "openai", model: "gpt-6.3-astra" },
      { kind: "tier", tier: "large", providerId: "openai" },
    ] as const) {
      expect(resolveModel(request, given)).toEqual({
        ok: true,
        providerId: "openai",
        model: "gpt-6.3-astra",
      });
    }
  });

  it("keeps ChatGPT plan restrictions when credits cover the subscription limit", () => {
    const given = facts({
      reports: reports({ ...restricted, requiresChatgptCredits: true }, limited),
      tierModels: { openai: { large: "gpt-6.1-sol" } },
    });
    expect(resolveModel(large, given)).toEqual({
      ok: false,
      failure: { kind: "model_not_allowed", provider: "openai", model: "gpt-6.1-sol" },
    });
  });

  it("keeps available Codex subscription capacity ahead of Claude", () => {
    expect(resolveModel(large, facts({ reports: reports(available, available) }))).toMatchObject({
      ok: true,
      providerId: "openai",
    });
  });

  it.each([
    ["Codex first when its account is usable", large, facts(), "openai", "gpt-6.3-astra"],
    ["Sol for a medium tier", medium, facts(), "openai", "gpt-6.2-sol"],
    ["Luna for a small tier", small, facts(), "openai", "gpt-6-luna"],
    [
      "Sol when the plan withholds Astra",
      large,
      facts({ reports: reports(noAstra) }),
      "openai",
      "gpt-6.2-sol",
    ],
    [
      "Terra when the plan withholds Astra and Sol",
      large,
      facts({ reports: reports(restricted) }),
      "openai",
      "gpt-5.6-terra",
    ],
    [
      "Claude when Codex is logged out",
      large,
      facts({ reports: reports(unauthorized) }),
      "anthropic",
      "claude-opus-5-6[1m]",
    ],
    [
      "Claude before Rome credits",
      large,
      facts({ reports: reports(unauthorized), logins: { openai: credits() } }),
      "anthropic",
      "claude-opus-5-6[1m]",
    ],
    [
      "Rome credits when no guardian account is logged in",
      large,
      facts({ reports: reports(unauthorized, unauthorized), logins: { openai: credits() } }),
      "openai",
      "gpt-6.3-astra",
    ],
    [
      "GPT-6.1 Sol on credits when the gateway serves it but not Astra or GPT-6.2 Sol",
      large,
      facts({
        reports: reports(unauthorized, unauthorized),
        logins: { openai: credits(["gpt-6.1-sol", "gpt-5.6-terra"]) },
      }),
      "openai",
      "gpt-6.1-sol",
    ],
    [
      "GPT-6.1 Sol for a medium tier on credits before the gateway lists its models",
      medium,
      facts({ reports: reports(unauthorized, unauthorized), logins: { openai: credits() } }),
      "openai",
      "gpt-6.1-sol",
    ],
    [
      "GPT-6.2 Sol for a medium tier on credits once the gateway lists it",
      medium,
      facts({
        reports: reports(unauthorized, unauthorized),
        logins: { openai: credits(["gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.6-terra"]) },
      }),
      "openai",
      "gpt-6.2-sol",
    ],
    [
      "GPT-6.1 Sol for a medium tier on credits when the gateway serves no GPT-6.2 Sol",
      medium,
      facts({
        reports: reports(unauthorized, unauthorized),
        logins: { openai: credits(["gpt-6.1-sol", "gpt-5.6-terra"]) },
      }),
      "openai",
      "gpt-6.1-sol",
    ],
    [
      "Terra on credits when the gateway serves neither Astra nor Sol",
      large,
      facts({
        reports: reports(unauthorized, unauthorized),
        logins: { openai: credits(["gpt-5.6-terra"]) },
      }),
      "openai",
      "gpt-5.6-terra",
    ],
    [
      "the guardian's tier model",
      large,
      facts({ tierModels: { openai: { large: "gpt-5.3-codex" } } }),
      "openai",
      "gpt-5.3-codex",
    ],
    ["the mock last", large, facts({ providers: ["mock"] }), "mock", "claude-opus-5-6[1m]"],
  ])("resolves a tier to %s", (_name, request, given, providerId, model) => {
    expect(resolveModel(request, given)).toEqual({ ok: true, providerId, model });
  });

  it("does not limit a model on Rome credits by the guardian's plan", () => {
    const given = facts({ reports: reports(restricted), logins: { openai: credits() } });
    expect(
      resolveModel(
        { kind: "exact", providerId: "openai", model: "gpt-6.1-sol", credits: true },
        given,
      ),
    ).toMatchObject({ ok: true });
  });

  it("runs a GPT-6.2 Sol ask on credits as the medium tier the gateway serves", () => {
    const ask = {
      kind: "exact",
      providerId: "openai",
      model: "gpt-6.2-sol",
      credits: true,
    } as const;
    // Before the gateway lists its models, Rome does not count on GPT-6.2 Sol.
    expect(
      resolveModel(ask, facts({ reports: reports(unauthorized), logins: { openai: credits() } })),
    ).toEqual({ ok: true, providerId: "openai", model: "gpt-6.1-sol" });
    expect(
      resolveModel(
        ask,
        facts({
          reports: reports(unauthorized),
          logins: { openai: credits(["gpt-6.3-astra", "gpt-6.1-sol"]) },
        }),
      ),
    ).toEqual({ ok: true, providerId: "openai", model: "gpt-6.1-sol" });
  });

  it("allows a served model by exact name, without the legacy effort suffix", () => {
    const given = facts({ logins: { openai: credits(["gpt-6.1-sol"]) } });
    expect(
      resolveModel({ kind: "exact", providerId: "openai", model: "gpt-6.1-sol:high" }, given),
    ).toMatchObject({ ok: true });
  });

  it("fails an exact ask on a logged-out provider, never substituting", () => {
    const given = facts({ reports: reports(available, unauthorized) });
    expect(
      resolveModel({ kind: "exact", providerId: "anthropic", model: "claude-sonnet-5-5" }, given),
    ).toEqual({
      ok: false,
      failure: {
        kind: "provider_unavailable",
        provider: "anthropic",
        availability: "unauthorized",
      },
    });
  });

  it("carries when a usage limit ends", () => {
    const given = facts({ reports: reports(limited) });
    expect(
      resolveModel({ kind: "exact", providerId: "openai", model: "gpt-6.1-sol" }, given),
    ).toEqual({
      ok: false,
      failure: {
        kind: "provider_unavailable",
        provider: "openai",
        availability: "usage_limit_reached",
        usageLimitUntil: "2026-11-07T12:00:00.000Z",
      },
    });
  });

  it("fails a tier whose first usable provider's login does not allow its model", () => {
    const given = facts({
      reports: reports(restricted),
      tierModels: { openai: { large: "gpt-6.1-sol" } },
    });
    expect(resolveModel(large, given)).toEqual({
      ok: false,
      failure: { kind: "model_not_allowed", provider: "openai", model: "gpt-6.1-sol" },
    });
  });

  it("keeps a tier restricted to Codex on the guardian's account while on Rome credits", () => {
    const given = facts({ reports: reports(unauthorized), logins: { openai: credits() } });
    expect(resolveModel({ kind: "tier", tier: "large", providerId: "openai" }, given)).toEqual({
      ok: false,
      failure: { kind: "provider_unavailable", provider: "openai", availability: "unauthorized" },
    });
  });

  it("does not spend credits on a tier the gateway cannot serve", () => {
    const given = facts({
      reports: reports(unauthorized, unauthorized),
      logins: { openai: credits(["gpt-6.1-sol"]) },
    });
    expect(resolveModel(small, given)).toEqual({
      ok: false,
      failure: { kind: "none_usable", allAtUsageLimit: false },
    });
  });

  it.each([
    [
      "every connected provider is at its limit",
      facts({ reports: reports(limited, limited) }),
      true,
    ],
    ["no provider is connected", facts({ reports: reports(unauthorized, unauthorized) }), false],
    [
      "Rome credits count as connected and not limited",
      facts({
        reports: reports(unauthorized, unauthorized),
        logins: { openai: credits(["gpt-6.1-sol"]) },
      }),
      false,
    ],
  ])("fails as none usable when %s", (_name, given, allAtUsageLimit) => {
    const outcome = resolveModel({ kind: "tier", tier: "small" }, given);
    expect(outcome).toEqual({ ok: false, failure: { kind: "none_usable", allAtUsageLimit } });
  });
});

describe("resolveModel on the default provider", () => {
  it("runs a tier on the default provider, even when another comes first in the old order", () => {
    const given = facts({ reports: reports(available, available), defaultProvider: "anthropic" });
    expect(resolveModel(large, given)).toEqual({
      ok: true,
      providerId: "anthropic",
      model: "claude-opus-5-6[1m]",
    });
  });

  it("keeps the session's model while it is on the default provider", () => {
    const pin = { providerId: "anthropic" as const, model: "claude-sonnet-5-5" };
    const given = facts({ reports: reports(available, available), defaultProvider: "anthropic" });
    expect(resolveModel({ ...large, pin }, given)).toEqual({
      ok: true,
      providerId: "anthropic",
      model: "claude-sonnet-5-5",
    });
  });

  it("drops a GPT-6.2 Sol pin on Rome credits before the gateway lists its models", () => {
    const pin = { providerId: "openai" as const, model: "gpt-6.2-sol" };
    const given = facts({
      reports: reports(unauthorized, unauthorized),
      defaultProvider: "rome_credits",
      logins: { openai: credits() },
    });
    expect(resolveModel({ ...medium, pin }, given)).toEqual({
      ok: true,
      providerId: "openai",
      model: "gpt-6.1-sol",
    });
  });

  it("drops a pin on another provider than the default", () => {
    const pin = { providerId: "openai" as const, model: "gpt-6.1-sol" };
    const given = facts({ reports: reports(available, available), defaultProvider: "anthropic" });
    expect(resolveModel({ ...large, pin }, given)).toMatchObject({
      ok: true,
      providerId: "anthropic",
    });
  });

  it("fails when the default cannot run, and never moves to another provider", () => {
    const given = facts({ reports: reports(available, limited), defaultProvider: "anthropic" });
    expect(resolveModel(large, given)).toEqual({
      ok: false,
      failure: {
        kind: "provider_unavailable",
        provider: "anthropic",
        availability: "usage_limit_reached",
        usageLimitUntil: "2026-11-07T12:00:00.000Z",
        followsDefault: true,
      },
    });
  });

  it("runs one ask on the provider an override names", () => {
    const given = facts({ reports: reports(available, limited), defaultProvider: "anthropic" });
    expect(resolveModel({ ...large, override: "openai" }, given)).toMatchObject({
      ok: true,
      providerId: "openai",
    });
  });

  it("runs Codex on Rome credits when they are the default", () => {
    const given = facts({
      reports: reports(unauthorized, available),
      logins: { openai: credits() },
      defaultProvider: "rome_credits",
    });
    expect(resolveModel(large, given)).toMatchObject({ ok: true, providerId: "openai" });
  });

  it("does not spend Rome credits for a chat that follows ChatGPT after its login went", () => {
    const given = facts({
      reports: reports(unauthorized, unauthorized),
      logins: { openai: credits() },
      defaultProvider: "openai",
    });
    expect(resolveModel(large, given)).toMatchObject({
      ok: false,
      failure: { kind: "provider_unavailable", provider: "openai", availability: "unauthorized" },
    });
    // An exact model the chat was kept on is no different.
    expect(
      resolveModel({ kind: "exact", providerId: "openai", model: "gpt-6.1-sol" }, given),
    ).toMatchObject({ ok: false, failure: { kind: "provider_unavailable" } });
  });

  it("spends Rome credits for an ask whose chat was moved onto them", () => {
    const given = facts({
      reports: reports(unauthorized, unauthorized),
      logins: { openai: credits() },
      defaultProvider: "openai",
    });
    expect(
      resolveModel(
        { kind: "exact", providerId: "openai", model: "gpt-6.1-sol", credits: true },
        given,
      ),
    ).toMatchObject({ ok: true, providerId: "openai" });
  });

  it("spends Rome credits with no default set only while no AI account is logged in", () => {
    const exact = { kind: "exact", providerId: "openai", model: "gpt-6.1-sol" } as const;
    const claudeIn = facts({
      reports: reports(unauthorized, available),
      logins: { openai: credits() },
    });
    expect(resolveModel(exact, claudeIn)).toMatchObject({
      ok: false,
      failure: { kind: "provider_unavailable", provider: "openai" },
    });
    const noneIn = facts({
      reports: reports(unauthorized, unauthorized),
      logins: { openai: credits() },
    });
    expect(resolveModel(exact, noneIn)).toMatchObject({ ok: true, providerId: "openai" });
  });

  it("runs a chat on Rome credits on Codex, at the strength of the model it keeps", () => {
    expect(
      modelResolutionRequest("anthropic/claude-opus-5-5[1m]", undefined, { tier: "large" }, true),
    ).toMatchObject({ kind: "exact", providerId: "openai", credits: true });
    expect(modelResolutionRequest(undefined, undefined, { tier: "large" }, true)).toEqual({
      kind: "tier",
      tier: "large",
      override: "openai",
      credits: true,
    });
    expect(
      modelResolutionRequest("anthropic/claude-opus-5-5[1m]", undefined, { tier: "large" }),
    ).toMatchObject({
      kind: "exact",
      model: "claude-opus-5-5[1m]",
      providerId: "anthropic",
    });
  });

  it("runs every chat on Rome credits while they are the default, a kept one too", () => {
    const given = facts({
      reports: reports(unauthorized, unauthorized),
      logins: { openai: credits() },
      defaultProvider: "rome_credits",
    });
    const kept = { kind: "exact", providerId: "openai", model: "gpt-6.1-sol" } as const;
    expect(resolveModel(kept, given)).toMatchObject({ ok: true, providerId: "openai" });
    // Once a login replaced them as the default, the same ask reads the guardian's account.
    expect(resolveModel(kept, { ...given, defaultProvider: "openai" })).toMatchObject({
      ok: false,
      failure: { kind: "provider_unavailable", provider: "openai" },
    });
  });

  it("runs a chat on Rome credits on the served model of its strength", () => {
    const given = facts({
      reports: reports(unauthorized, unauthorized),
      logins: { openai: credits(["gpt-6-luna", "gpt-5.6-terra"]) },
    });
    expect(
      resolveModel(
        { kind: "exact", providerId: "openai", model: "gpt-6-astra", credits: true },
        given,
      ),
    ).toEqual({ ok: true, providerId: "openai", model: "gpt-5.6-terra" });
  });

  it("finds none usable with no default and nothing signed in", () => {
    const given = facts({ reports: reports(unauthorized, unauthorized) });
    expect(resolveModel(large, given)).toMatchObject({
      ok: false,
      failure: { kind: "none_usable" },
    });
  });
});

describe("an unchecked move keeps every existing chat: a held session", () => {
  const heldOn = (
    provider: "anthropic" | "openai",
    selection?: Parameters<typeof modelResolutionRequest>[0],
    pin?: { providerId: "anthropic" | "openai"; model: string },
  ) => modelResolutionRequest(selection, pin, { tier: "large" }, true, provider);

  it("runs its tier on the provider it was held on, not on the default", () => {
    expect(
      resolveModel(
        heldOn("anthropic"),
        facts({ reports: reports(available, available), defaultProvider: "openai" }),
      ),
    ).toMatchObject({ ok: true, providerId: "anthropic" });
  });

  it("keeps the model it last ran there", () => {
    const pin = { providerId: "anthropic" as const, model: "claude-sonnet-5-5" };
    expect(
      resolveModel(
        heldOn("anthropic", undefined, pin),
        facts({ reports: reports(available, available), defaultProvider: "openai" }),
      ),
    ).toEqual({ ok: true, providerId: "anthropic", model: "claude-sonnet-5-5" });
  });

  it("never spends Rome credits: a held ChatGPT chat shows its own account's card", () => {
    expect(
      resolveModel(
        heldOn("openai", "openai/gpt-6.1-sol"),
        facts({
          reports: reports(unauthorized, unauthorized),
          logins: { openai: credits() },
          defaultProvider: "rome_credits",
        }),
      ),
    ).toMatchObject({
      ok: false,
      failure: { kind: "provider_unavailable", provider: "openai", availability: "unauthorized" },
    });
  });

  it("a held Claude chat shows Claude's card while Rome credits are the default", () => {
    expect(
      resolveModel(
        heldOn("anthropic"),
        facts({
          reports: reports(unauthorized, unauthorized),
          logins: { openai: credits() },
          defaultProvider: "rome_credits",
        }),
      ),
    ).toMatchObject({ ok: false, failure: { provider: "anthropic" } });
  });

  it("keeps a held chat with a provider-restricted agent on its own account under a credits default", () => {
    const ask = modelResolutionRequest(
      "openai/gpt-6.1-sol",
      undefined,
      { tier: "large", providerId: "openai" },
      true,
      "openai",
    );
    expect(ask).toMatchObject({ kind: "exact", providerId: "openai", ownAccount: true });
    expect(ask).not.toHaveProperty("credits");
    expect(
      resolveModel(
        ask,
        facts({
          reports: reports(unauthorized, unauthorized),
          logins: { openai: credits() },
          defaultProvider: "rome_credits",
        }),
      ),
    ).toMatchObject({ ok: false, failure: { provider: "openai", availability: "unauthorized" } });
  });

  it("leaves an agent restricted to a provider where its agent put it", () => {
    expect(
      modelResolutionRequest(
        undefined,
        undefined,
        { tier: "large", providerId: "openai" },
        false,
        "anthropic",
      ),
    ).toEqual({ kind: "tier", tier: "large", providerId: "openai", ownAccount: true });
  });
});

describe("a Claude model the provider refused to the login", () => {
  const noFable: ModelAccountReport = {
    ...available,
    account: { ...available.account, modelsDenied: ["claude-fable-5-1[1m]"] },
  };
  const onClaude = (claude: ModelAccountReport, over: Partial<ModelResolutionFacts> = {}) =>
    facts({ reports: reports(available, claude), defaultProvider: "anthropic", ...over });
  const opus = { ok: true, providerId: "anthropic", model: "claude-opus-5-6[1m]" };

  it("gives way to Opus when the guardian chose it for a tier", () => {
    const tierModels = { anthropic: { large: "claude-fable-5-1[1m]" } };
    expect(resolveModel(large, onClaude(noFable, { tierModels }))).toEqual(opus);
    expect(resolveModel(large, onClaude(available, { tierModels }))).toEqual({
      ...opus,
      model: "claude-fable-5-1[1m]",
    });
  });

  it("gives way to Opus when a chat or an agent names it", () => {
    const ask = { kind: "exact", providerId: "anthropic", model: "claude-fable-5-1[1m]" } as const;
    expect(resolveModel(ask, onClaude(noFable))).toEqual(opus);
    expect(resolveModel(ask, facts({ reports: reports(available, noFable) }))).toEqual(opus);
  });

  it("runs Opus for a session pinned to it", () => {
    const pin = { providerId: "anthropic" as const, model: "claude-fable-5-1[1m]" };
    expect(resolveModel({ ...large, pin }, onClaude(noFable))).toEqual(opus);
    expect(
      resolveModel({ ...large, pin }, facts({ reports: reports(available, noFable) })),
    ).toEqual(opus);
  });

  it("keeps a refused pin's strength, whatever the tier asks", () => {
    const pin = { providerId: "anthropic" as const, model: "claude-fable-5-1[1m]" };
    const tierModels = { anthropic: { large: "claude-haiku-5-5" } };
    expect(resolveModel({ ...medium, pin }, onClaude(noFable))).toEqual(opus);
    expect(resolveModel({ ...large, pin }, onClaude(noFable, { tierModels }))).toEqual(opus);
  });

  it("skips a refused Opus version even when the tier omits the context suffix", () => {
    const model = "claude-opus-5-6";
    const claude = { ...available, account: { ...available.account, modelsDenied: [model] } };
    const tierModels = { anthropic: { large: model } };
    expect(resolveModel(large, onClaude(claude, { tierModels }))).toEqual({
      ...opus,
      model: "claude-opus-5-5[1m]",
    });
  });

  it("tries both versions of a model before switching a turn to the other model", () => {
    const denied = (...modelsDenied: string[]): ModelAccountReport => ({
      ...available,
      account: { ...available.account, modelsDenied },
    });
    const sonnet = { ok: true, providerId: "anthropic", model: "claude-sonnet-5-6" };
    expect(resolveModel(small, onClaude(denied("claude-haiku-5-5")))).toEqual(sonnet);
    expect(resolveModel(medium, onClaude(denied("claude-sonnet-5-6")))).toEqual({
      ...sonnet,
      model: "claude-sonnet-5-5",
    });
    expect(
      resolveModel(medium, onClaude(denied("claude-sonnet-5-6", "claude-sonnet-5-5"))),
    ).toEqual(opus);
    expect(resolveModel(large, onClaude(denied("claude-opus-5-6[1m]")))).toEqual({
      ...opus,
      model: "claude-opus-5-5[1m]",
    });
    expect(
      resolveModel(large, onClaude(denied("claude-opus-5-6[1m]", "claude-opus-5-5[1m]"))),
    ).toEqual(sonnet);
  });

  it("fails when the provider refused every stand-in too, and never moves to Codex", () => {
    const none: ModelAccountReport = {
      ...available,
      account: {
        ...available.account,
        modelsDenied: [
          "claude-fable-5-1[1m]",
          "claude-opus-5-6[1m]",
          "claude-opus-5-5[1m]",
          "claude-sonnet-5-6",
          "claude-sonnet-5-5",
        ],
      },
    };
    const ask = { kind: "exact", providerId: "anthropic", model: "claude-fable-5-1[1m]" } as const;
    expect(resolveModel(ask, onClaude(none))).toEqual({
      ok: false,
      failure: { kind: "model_not_allowed", provider: "anthropic", model: "claude-fable-5-1[1m]" },
    });
    expect(resolveModel(large, onClaude(none))).toEqual({
      ok: false,
      failure: { kind: "model_not_allowed", provider: "anthropic", model: "claude-opus-5-6[1m]" },
    });
  });

  it("still fails an exact Codex ask the plan does not allow", () => {
    const ask = { kind: "exact", providerId: "openai", model: "gpt-6.3-astra" } as const;
    expect(resolveModel(ask, facts({ reports: reports(noAstra, available) }))).toEqual({
      ok: false,
      failure: { kind: "model_not_allowed", provider: "openai", model: "gpt-6.3-astra" },
    });
  });
});
