// Model resolution: which provider and model a run uses. The ask is a tier or
// an exact model, and resolveModel answers it from facts the resolver reads.
// A provider must be usable first, then its login must allow the model, or on
// Claude the model's stand-in.
// docs/domains/agents.md carries the language.

import { OPEN_CODE_CANDIDATES } from "@rome/api-types/models";
import {
  accountAllowsModel,
  type AccountedProviderId,
  type ModelAccountReport,
  type ModelAccountReports,
  type ProviderAvailabilityState,
  providerAuthorized,
  providerUsable,
  withUnconfirmedLimitsLifted,
} from "./model-account-report.js";
import { stripLegacyReasoningSuffix } from "./model-alias.js";
import type { CodexLogin } from "./model-login.js";
import type { ProviderId } from "./model-port.js";
import {
  CLAUDE_OPUS_SELECTION,
  CLAUDE_OPUS_SELECTIONS,
  CLAUDE_SONNET_SELECTION,
  CLAUDE_SONNET_SELECTIONS,
  CODEX_LUNA_MODEL,
  CODEX_MEDIUM_SELECTIONS,
  CODEX_STRONG_SELECTIONS,
  CODEX_TERRA_MODEL,
  MODEL_SELECTIONS,
  type ModelSelectionId,
} from "./model-selection.js";
import type { ModelTier } from "./model-tier.js";
import { providerAvailability } from "./provider-availability.js";
import { providerOfDefault, signedInProviders, type DefaultProvider } from "./default-provider.js";
import { firstAllowedSelection, followingSelection } from "./model-strength.js";

/**
 * What a run asks for. `providerId` on a tier restricts it to that provider's
 * guardian account. A tier without one follows the default provider: `pin` is
 * the model the session last ran, kept while it is on that provider, and
 * `override` runs this one ask on another provider (the guardian's "run them
 * on {other} now").
 */
export type ModelResolutionRequest = (
  | {
      kind: "tier";
      tier: ModelTier;
      providerId?: ProviderId;
      pin?: { providerId: ProviderId; model: string };
      override?: AccountedProviderId;
    }
  | { kind: "exact"; providerId: ProviderId; model: string }
) & {
  /**
   * The ask runs on Codex through Rome credits, as every chat does while they
   * are the instance's default. Without it, only a default of Rome credits
   * spends them.
   */
  credits?: true;
  /**
   * The ask runs on the guardian's own account, never on Rome credits, even
   * while they are the default: the session is held on a provider.
   */
  ownAccount?: true;
  /**
   * The ask may run on a provider whose usage limit the account holds but
   * could not confirm with a usage read. "check" is a turn the guardian asked
   * for just now, which finds out whether the limit still holds; it is read
   * so only when no provider runs on the reports as they are. "pass" opens
   * a session and runs no turn itself, so each of its turns asks again.
   * Absent, such a limit refuses the ask as any limit does.
   */
  unconfirmedLimit?: "check" | "pass";
};

/** The guardian's choice of model for each tier and provider. */
export type TierModels = Partial<Record<AccountedProviderId, Partial<Record<ModelTier, string>>>>;

/** Port. The guardian's tier models, read for each tier ask. */
export interface TierModelsSetting {
  /** Malformed and blank values read as absent. */
  read(): Promise<TierModels>;
}

/** What the rule reads. The resolver reads each once per ask. */
export interface ModelResolutionFacts {
  /** The providers this Rome runs. The order they are tried in is the rule's. */
  providers: readonly ProviderId[];
  /** Exact models the OpenCode adapter can run now. Missing means none. */
  openCodeModels?: ReadonlySet<string>;
  reports: ModelAccountReports;
  /** The login in effect per provider, where it changes resolution. Only Codex's does today. */
  logins: { openai?: CodexLogin };
  /** Read only for a tier ask. */
  tierModels?: TierModels;
  /**
   * The provider a tier that follows the default runs on. Undefined, before
   * a default is set, keeps the order Rome used before the default existed.
   */
  defaultProvider?: DefaultProvider;
}

/** Why no provider can serve the ask, as facts. The resolver words them. */
export type ModelResolutionFailure =
  | {
      kind: "provider_unavailable";
      provider: AccountedProviderId;
      availability: Exclude<ProviderAvailabilityState, "available">;
      usageLimitUntil?: string;
      /** The ask followed the default provider rather than naming a model. */
      followsDefault?: boolean;
    }
  | { kind: "model_not_allowed"; provider: AccountedProviderId; model: string }
  | { kind: "open_code_unavailable"; model?: string }
  | { kind: "none_usable"; allAtUsageLimit: boolean };

export type ModelResolutionOutcome =
  | { ok: true; providerId: ProviderId; model: string }
  | { ok: false; failure: ModelResolutionFailure };

const CLAUDE_TIER_MODELS: Record<ModelTier, string> = {
  large: MODEL_SELECTIONS[CLAUDE_OPUS_SELECTION].model,
  medium: MODEL_SELECTIONS[CLAUDE_SONNET_SELECTION].model,
  small: MODEL_SELECTIONS["anthropic/claude-haiku-5-5"].model,
};

const MOCK_TIER_MODELS: Record<ModelTier, string> = CLAUDE_TIER_MODELS;

/**
 * How Codex is reached for this ask. On Rome credits the guardian's plan does
 * not limit the models: the gateway's list does, when it has said.
 */
interface CodexTerms {
  report: ModelAccountReport | undefined;
  credits: boolean;
  served: ReadonlySet<string> | null;
}

/**
 * Models newer than what the Rome credits gateway has served. Before the
 * gateway lists its models, Rome does not count on these, so a tier or a pin
 * runs one the gateway has served instead.
 */
const CREDITS_UNCONFIRMED_MODELS: ReadonlySet<string> = new Set([
  MODEL_SELECTIONS["openai/gpt-6.2-sol"].model,
]);

function codexAllows(terms: CodexTerms, model: string): boolean {
  if (terms.served) return terms.served.has(stripLegacyReasoningSuffix(model));
  if (terms.credits) return !CREDITS_UNCONFIRMED_MODELS.has(stripLegacyReasoningSuffix(model));
  return !terms.report || accountAllowsModel(terms.report.account, model);
}

/**
 * Whether Codex may run `model`: on Rome credits by the gateway's list, or
 * before it lists its models without the newest ones; else by the guardian's plan.
 */
export function codexModelAllowed(
  terms: {
    report: ModelAccountReport | undefined;
    credits: boolean;
    modelsServed: readonly string[] | null;
  },
  model: string,
): boolean {
  const served = terms.credits && terms.modelsServed ? new Set(terms.modelsServed) : null;
  return codexAllows({ report: terms.report, credits: terms.credits, served }, model);
}

/** Large runs Codex's strong model and medium its Sol; small Luna, else Terra. */
function codexTierModel(tier: ModelTier, terms: CodexTerms): string {
  const allows = (model: string) => codexAllows(terms, model);
  if (tier === "small") return allows(CODEX_LUNA_MODEL) ? CODEX_LUNA_MODEL : CODEX_TERRA_MODEL;
  const models = tier === "large" ? CODEX_STRONG_SELECTIONS : CODEX_MEDIUM_SELECTIONS;
  return MODEL_SELECTIONS[firstAllowedSelection(models, allows)].model;
}

function tierModel(
  providerId: AccountedProviderId | "mock",
  tier: ModelTier,
  tierModels: TierModels | undefined,
  codex: CodexTerms,
): string {
  if (providerId === "mock") return MOCK_TIER_MODELS[tier];
  const chosen = tierModels?.[providerId]?.[tier];
  if (chosen) return chosen;
  return providerId === "openai" ? codexTierModel(tier, codex) : CLAUDE_TIER_MODELS[tier];
}

function unusable(
  providerId: ProviderId,
  reports: ModelAccountReports,
  login: CodexLogin | undefined,
): ModelResolutionFailure | undefined {
  if (providerId === "mock" || providerId === "opencode") return undefined;
  const report = reports[providerId];
  if (!report) return undefined;
  const availability = providerAvailability(report, providerId === "openai" ? login : undefined);
  if (availability === "available") return undefined;
  return {
    kind: "provider_unavailable",
    provider: providerId,
    availability,
    ...(report.usageLimitUntil ? { usageLimitUntil: report.usageLimitUntil } : {}),
  };
}

/**
 * How the logins in effect limit the models of this ask: Codex by its terms,
 * Claude by the models the provider refused to its login.
 */
interface LoginTerms {
  codex: CodexTerms;
  claude: ModelAccountReport | undefined;
}

function notAllowed(
  providerId: ProviderId,
  model: string,
  terms: LoginTerms,
): ModelResolutionFailure | undefined {
  if (providerId === "openai" && !codexAllows(terms.codex, model)) {
    return { kind: "model_not_allowed", provider: "openai", model };
  }
  if (
    providerId === "anthropic" &&
    terms.claude &&
    !accountAllowsModel(terms.claude.account, model)
  ) {
    return { kind: "model_not_allowed", provider: "anthropic", model };
  }
  return undefined;
}

/**
 * The models Claude runs in place of one the provider refused to the login,
 * in order: Rome's model of the same strength, then the other one. So Fable
 * or Opus gives way to Opus, else Sonnet, and Sonnet or Haiku to Sonnet,
 * else Opus.
 */
function claudeStandIns(model: string): string[] {
  const opus = CLAUDE_OPUS_SELECTIONS.map((id) => MODEL_SELECTIONS[id].model);
  const sonnet = CLAUDE_SONNET_SELECTIONS.map((id) => MODEL_SELECTIONS[id].model);
  return /sonnet|haiku/i.test(model) ? [...sonnet, ...opus] : [...opus, ...sonnet];
}

/**
 * `model` on the provider, or the failure the login gives it. A Claude model
 * the provider refused to the login gives way to the first stand-in it has
 * not refused: Claude learns what a login may run only from a refusal, so
 * whoever chose the model could not have known.
 */
function onModel(providerId: ProviderId, model: string, terms: LoginTerms): ModelResolutionOutcome {
  const failure = notAllowed(providerId, model, terms);
  if (failure && providerId === "anthropic") {
    const standIn = claudeStandIns(model).find((m) => !notAllowed(providerId, m, terms));
    if (standIn) return { ok: true, providerId, model: standIn };
  }
  return answer(providerId, model, failure);
}

function answer(
  providerId: ProviderId,
  model: string,
  failure: ModelResolutionFailure | undefined,
): ModelResolutionOutcome {
  return failure ? { ok: false, failure } : { ok: true, providerId, model };
}

/**
 * An exact ask resolves to exactly that model or fails, except a Claude model
 * the provider refused to the login, which gives way to its stand-in on Claude
 * (`onModel`). A tier restricted to a
 * provider runs there. Any other tier runs on the default provider, or the
 * provider its override names, and fails when that provider cannot run: no
 * other provider stands in. Without a default setting, a tier resolves on the
 * first usable provider in the order Rome used before: Codex subscription
 * capacity, Claude, Codex on ChatGPT credits, Codex on Rome credits, then the
 * mock. When the chosen provider's login does not allow the tier's model and
 * it has no stand-in there, the ask fails rather than trying another provider.
 */
export function resolveModel(
  request: ModelResolutionRequest,
  facts: ModelResolutionFacts,
): ModelResolutionOutcome {
  const confirmed = resolveOn(request, facts, facts.reports);
  if (confirmed.ok || !request.unconfirmedLimit) return confirmed;
  // Only when nothing runs on the reports as read does an unconfirmed limit
  // read as available: a provider that plainly runs never gives way to one
  // whose limit is still to be checked.
  return resolveOn(request, facts, withUnconfirmedLimitsLifted(facts.reports));
}

function resolveOn(
  request: ModelResolutionRequest,
  facts: ModelResolutionFacts,
  reports: ModelResolutionFacts["reports"],
): ModelResolutionOutcome {
  // Only an exact ask can use OpenCode. A tier must not turn a stale
  // OpenCode pin into a turn on the default account.
  if (
    request.providerId === "opencode" ||
    (request.kind === "tier" && request.pin?.providerId === "opencode")
  ) {
    const model = request.kind === "exact" ? request.model : undefined;
    if (
      model &&
      !request.credits &&
      facts.defaultProvider !== "rome_credits" &&
      facts.providers.includes("opencode") &&
      facts.openCodeModels?.has(model) &&
      OPEN_CODE_CANDIDATES.some((entry) => entry.modelId === model)
    ) {
      return { ok: true, providerId: "opencode", model };
    }
    return { ok: false, failure: { kind: "open_code_unavailable", model } };
  }

  // A Rome credits login serves Codex only while credits are the default, or,
  // with no default set, while no AI account is logged in. Any other ask reads
  // the guardian's own ChatGPT account, which shows its card.
  const spendsCredits =
    request.ownAccount !== true &&
    (request.credits === true ||
      facts.defaultProvider === "rome_credits" ||
      (!facts.defaultProvider && signedInProviders(reports, true).rome_credits));
  const login =
    facts.logins.openai?.kind === "rome_credits" && !spendsCredits
      ? undefined
      : facts.logins.openai;
  const credits = login?.kind === "rome_credits";
  const served =
    login?.kind === "rome_credits" && login.modelsServed ? new Set(login.modelsServed) : null;
  const codex: CodexTerms = { report: reports.openai, credits, served };
  const terms: LoginTerms = { codex, claude: reports.anthropic };
  const runs = (providerId: ProviderId): boolean => facts.providers.includes(providerId);

  if (request.kind === "exact") {
    const { providerId, model } = request;
    // On Rome credits a chat runs what the gateway serves, or before it lists
    // its models what it always served: a model it does not serve gives way
    // to the served model of the same tier.
    if (
      request.credits === true &&
      providerId === "openai" &&
      credits &&
      !codexAllows(codex, model)
    ) {
      const tier: ModelTier = /luna|terra|mini/i.test(model)
        ? "small"
        : /sol/i.test(model)
          ? "medium"
          : "large";
      const fallback = codexTierModel(tier, codex);
      return answer("openai", fallback, notAllowed("openai", fallback, terms));
    }
    const failure = unusable(providerId, reports, login);
    if (failure) return { ok: false, failure };
    return onModel(providerId, model, terms);
  }

  const onTier = (providerId: AccountedProviderId | "mock", on = terms): ModelResolutionOutcome =>
    onModel(providerId, tierModel(providerId, request.tier, facts.tierModels, on.codex), on);

  // A tier restricted to one provider asks about the guardian's own account,
  // so Rome credits do not count. Image generation needs ChatGPT's hosted
  // tools, which the credits gateway rejects.
  if (request.providerId) {
    const failure = unusable(request.providerId, reports, undefined);
    if (failure) return { ok: false, failure };
    return onTier(request.providerId, {
      ...terms,
      codex: { report: reports.openai, credits: false, served: null },
    });
  }

  const following =
    request.override ??
    (facts.defaultProvider ? providerOfDefault(facts.defaultProvider) : undefined);
  if (following) return onDefault(following);

  // Before the default existed: the pin decides, else the first usable
  // provider in a fixed order.
  if (request.pin) {
    const { providerId, model } = request.pin;
    const failure = unusable(providerId, reports, login);
    if (failure) return { ok: false, failure };
    return onModel(providerId, model, terms);
  }
  const codexAccountUsable = runs("openai") && providerUsable(reports.openai);
  if (codexAccountUsable && !reports.openai?.requiresChatgptCredits) return onTier("openai");
  if (runs("anthropic") && providerUsable(reports.anthropic)) return onTier("anthropic");
  if (codexAccountUsable) return onTier("openai");
  // Rome credits take a tier only when no guardian account can, and only one
  // whose default model the gateway serves. A tier model the guardian chose is
  // taken as asked, and fails if the gateway does not serve it.
  const creditsServeTier =
    !served ||
    Boolean(facts.tierModels?.openai?.[request.tier]) ||
    served.has(codexTierModel(request.tier, codex));
  if (runs("openai") && credits && creditsServeTier) return onTier("openai");
  if (runs("mock")) return onTier("mock");

  return noneUsable();

  // The default provider runs the ask, or nothing does: no other provider
  // stands in. Within it the session keeps the model it last ran.
  function onDefault(provider: AccountedProviderId): ModelResolutionOutcome {
    if (!runs(provider)) return runs("mock") ? onTier("mock") : noneUsable();
    const failure = unusable(provider, reports, login);
    if (failure) {
      return {
        ok: false,
        failure:
          failure.kind === "provider_unavailable" ? { ...failure, followsDefault: true } : failure,
      };
    }
    const pin = request.kind === "tier" ? request.pin : undefined;
    // A Claude pin the provider refused keeps its strength through its stand-in.
    if (pin && pin.providerId === "anthropic" && provider === "anthropic") {
      return onModel(provider, pin.model, terms);
    }
    if (pin && pin.providerId === provider && !notAllowed(provider, pin.model, terms)) {
      return { ok: true, providerId: provider, model: pin.model };
    }
    return onTier(provider);
  }

  function noneUsable(): ModelResolutionOutcome {
    // On Rome credits Codex counts as connected and not at its limit.
    const connected: ProviderAvailabilityState[] = [];
    if (runs("openai")) {
      if (credits) connected.push("available");
      else if (reports.openai && providerAuthorized(reports.openai))
        connected.push(reports.openai.state);
    }
    if (runs("anthropic") && reports.anthropic && providerAuthorized(reports.anthropic)) {
      connected.push(reports.anthropic.state);
    }
    return {
      ok: false,
      failure: {
        kind: "none_usable",
        allAtUsageLimit:
          connected.length > 0 && connected.every((state) => state === "usage_limit_reached"),
      },
    };
  }
}

/**
 * The ask: the chat's exact selection, else the agent's exact model, else its
 * tier. A tier that names no provider follows the default provider and keeps
 * the session's pin while the pin is on that provider. `credits` runs it on
 * Codex through Rome credits, at the strength the chat's model has. `held`
 * keeps a session on the provider it was held on when the default changed:
 * its tier runs there, on the guardian's own account, and Rome credits never
 * stand in. Throws on an agent with neither a tier nor a provider and model,
 * or with a model beside a tier.
 */
export function modelResolutionRequest(
  selectionId: ModelSelectionId | undefined,
  pin: { providerId: ProviderId; model: string } | undefined,
  agent: { tier?: ModelTier; providerId?: ProviderId; modelId?: string },
  credits = false,
  held?: AccountedProviderId,
): ModelResolutionRequest {
  const selected = selectionId && MODEL_SELECTIONS[selectionId];
  if (
    pin &&
    selected &&
    (selected.providerId === "opencode" || pin.providerId === "opencode") &&
    (pin.providerId !== selected.providerId || pin.model !== selected.model)
  ) {
    throw new Error("Start a new chat to use a different model.");
  }
  const chosen = selected ?? pin;
  if (chosen?.providerId === "opencode") {
    return {
      kind: "exact",
      providerId: "opencode",
      model: chosen.model,
      ...(credits ? { credits: true as const } : {}),
    };
  }
  if (held) {
    // An agent that names its own provider keeps it; one that does not runs
    // its tier where the conversation is held. Either way the ask stays on
    // the guardian's own account, and Rome credits never stand in.
    const restricted = agent.modelId !== undefined || agent.providerId !== undefined;
    return {
      ...modelAsk(selectionId, pin, restricted ? agent : { ...agent, providerId: held }),
      ownAccount: true,
    };
  }
  if (!credits) return modelAsk(selectionId, pin, agent);
  // Rome credits run Codex: the chat's model, whoever chose it, runs at its
  // strength there.
  return { ...modelAsk(selectionId, pin, agent, "openai"), credits: true };
}

function modelAsk(
  selectionId: ModelSelectionId | undefined,
  pin: { providerId: ProviderId; model: string } | undefined,
  agent: { tier?: ModelTier; providerId?: ProviderId; modelId?: string },
  override?: AccountedProviderId,
): ModelResolutionRequest {
  if (selectionId) {
    // A one-off override runs the selection's strength on that provider.
    const id = override ? followingSelection(selectionId, override) : selectionId;
    const { providerId, model } = MODEL_SELECTIONS[id];
    return { kind: "exact", providerId, model };
  }
  if (agent.modelId !== undefined) {
    if (!agent.providerId || !agent.modelId || agent.tier !== undefined) {
      throw new Error("An agent modelId requires a provider and cannot be combined with tier");
    }
    if (pin && pin.providerId === agent.providerId) return { kind: "exact", ...pin };
    return {
      kind: "exact",
      providerId: agent.providerId,
      model: agent.modelId,
    };
  }
  if (!agent.tier) {
    throw new Error("Agent config requires a tier or a provider with modelId");
  }
  if (agent.providerId) {
    // Restricted to one provider: the pin still holds the model it last ran there.
    if (pin && pin.providerId === agent.providerId) return { kind: "exact", ...pin };
    return { kind: "tier", tier: agent.tier, providerId: agent.providerId };
  }
  return {
    kind: "tier",
    tier: agent.tier,
    ...(pin ? { pin } : {}),
    ...(override ? { override } : {}),
  };
}
