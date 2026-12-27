// The model resolver: names the provider and model a run uses, or says why
// none can. It reads the facts once per ask, leaves the decision to
// resolveModel and words a failure as the wire error.
// docs/domains/agents.md carries the language.

import type { ModelAccounts } from "./model-accounts.js";
import type { AgentLog } from "../domain/agent-log.js";
import type { AccountedProviderId, ModelAccountReports } from "../domain/model-account-report.js";
import type { CodexLogins } from "../domain/model-login.js";
import type { DefaultProviders } from "./default-providers.js";
import type { ModelProvider, ProviderId } from "../domain/model-port.js";
import {
  resolveModel,
  type ModelResolutionFailure,
  type ModelResolutionRequest,
  type TierModels,
  type TierModelsSetting,
} from "../domain/model-resolution.js";

export type ModelResolutionErrorCode =
  | "model_provider_unavailable"
  | "model_unavailable"
  | "no_model_provider_available";

export type ModelResolutionErrorReason =
  | "not_logged_in"
  | "quota_exhausted"
  | "model_access_denied"
  | "no_available_provider";

export interface ModelResolutionErrorPayload {
  error: string;
  code: ModelResolutionErrorCode;
  provider?: AccountedProviderId;
  reason: ModelResolutionErrorReason;
  /** The turn followed the default provider rather than naming a model. */
  followsDefault?: boolean;
  /** When the provider's usage limit ends, for a quota failure. */
  usageLimitUntil?: string;
  /** The model that may not run, for a model the login does not allow. */
  model?: string;
}

/** A recoverable model-selection failure safe to expose over HTTP/SSE. */
export class ModelResolutionError extends Error {
  readonly code: ModelResolutionErrorCode;
  readonly provider?: AccountedProviderId;
  readonly reason: ModelResolutionErrorReason;
  readonly followsDefault?: boolean;
  readonly usageLimitUntil?: string;
  readonly model?: string;

  constructor(
    message: string,
    details: {
      code: ModelResolutionErrorCode;
      provider?: AccountedProviderId;
      reason: ModelResolutionErrorReason;
      followsDefault?: boolean;
      usageLimitUntil?: string;
      model?: string;
    },
  ) {
    super(message);
    this.name = "ModelResolutionError";
    this.code = details.code;
    this.provider = details.provider;
    this.reason = details.reason;
    this.followsDefault = details.followsDefault;
    this.usageLimitUntil = details.usageLimitUntil;
    this.model = details.model;
  }
}

export function toModelResolutionErrorPayload(error: unknown): ModelResolutionErrorPayload | null {
  if (!(error instanceof ModelResolutionError)) return null;
  return {
    error: error.message,
    code: error.code,
    ...(error.provider ? { provider: error.provider } : {}),
    reason: error.reason,
    ...(error.followsDefault ? { followsDefault: true } : {}),
    ...(error.usageLimitUntil ? { usageLimitUntil: error.usageLimitUntil } : {}),
    ...(error.model ? { model: error.model } : {}),
  };
}

export interface ModelResolution {
  modelProvider: ModelProvider;
  model: string;
  /**
   * Set when the ask runs to check a usage limit the account could not
   * confirm: the turn calls it once it ends, so the next check may run.
   */
  endLimitCheck?: () => void;
}

export interface ModelResolver {
  /** Rejects with ModelResolutionError when none can serve, and a plain Error for an unknown provider. */
  resolve(request: ModelResolutionRequest): Promise<ModelResolution>;
  /** Synchronous so readiness cannot change between the check and dispatch. */
  assertOpenCodeReady?(model: string, credits: boolean): void;
}

/** What an ask resolves to now, for the model menu to name. */
export interface ModelPreview {
  /**
   * The provider and model `request` runs on now, as `resolve` decides it,
   * or null when none can. It only reads: no limit check starts and no
   * account is read again.
   */
  preview(
    request: ModelResolutionRequest,
  ): Promise<{ providerId: ProviderId; model: string } | null>;
}

export interface CreateModelResolverOptions {
  accounts: Pick<ModelAccounts, "read"> & { refresh(provider?: ProviderId): Promise<unknown> };
  providers: ModelProvider[];
  /** The ready subset of the approved models, read afresh for each OpenCode ask. */
  openCodeModels?: ReadonlySet<string>;
  tierModels?: TierModelsSetting;
  codexLogins?: Pick<CodexLogins, "login">;
  /** Absent, a tier resolves in the order Rome used before the default existed. */
  defaults?: Pick<DefaultProviders, "ready" | "current">;
  log?: AgentLog;
}

// What people call each provider. The port carries the provider's id only;
// the label is Rome's wording, so it lives with the messages that use it.
const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  anthropic: "Claude",
  openai: "Codex (ChatGPT)",
  mock: "Mock",
  opencode: "OpenCode",
};

function providerDisplayName(id: ProviderId): string {
  return PROVIDER_DISPLAY_NAMES[id];
}

// Agents, apps, and logs see only the message, not the reason field, so the
// message itself names the cause and when a usage limit ends.
function resolutionError(failure: ModelResolutionFailure): ModelResolutionError {
  switch (failure.kind) {
    case "provider_unavailable": {
      const name = providerDisplayName(failure.provider);
      const limited = failure.availability === "usage_limit_reached";
      const cause = !limited
        ? `${name} is not signed in`
        : failure.usageLimitUntil
          ? `${name} has reached its usage limit until ${failure.usageLimitUntil}`
          : `${name} has reached its usage limit`;
      return new ModelResolutionError(`Selected model provider is unavailable: ${cause}`, {
        code: "model_provider_unavailable",
        provider: failure.provider,
        reason: limited ? "quota_exhausted" : "not_logged_in",
        ...(failure.followsDefault ? { followsDefault: true } : {}),
        ...(failure.usageLimitUntil ? { usageLimitUntil: failure.usageLimitUntil } : {}),
      });
    }
    case "model_not_allowed":
      return new ModelResolutionError(`Selected model is unavailable: ${failure.model}`, {
        code: "model_unavailable",
        provider: failure.provider,
        reason: "model_access_denied",
        model: failure.model,
      });
    case "open_code_unavailable":
      return new ModelResolutionError("The selected model is unavailable on OpenCode", {
        code: "model_unavailable",
        reason: "no_available_provider",
        model: failure.model,
      });
    case "none_usable":
      return new ModelResolutionError(
        failure.allAtUsageLimit
          ? "All connected model providers have reached their usage limits"
          : "No model provider is available",
        {
          code: "no_model_provider_available",
          reason: failure.allAtUsageLimit ? "quota_exhausted" : "no_available_provider",
        },
      );
  }
}

/** The provider whose account a failure asks to read again. Undefined reads them all. */
function refreshScope(failure: ModelResolutionFailure): AccountedProviderId | undefined {
  if (failure.kind === "provider_unavailable") return failure.provider;
  if (failure.kind === "model_not_allowed") return failure.provider;
  return undefined;
}

/**
 * How long a check of an unconfirmed usage limit holds its provider when its
 * turn never says it ended, so a lost end cannot stop every later check.
 */
export const LIMIT_CHECK_MAX_MS = 30 * 60 * 1000;

export function createModelResolver(
  options: CreateModelResolverOptions,
): ModelResolver & ModelPreview {
  const providers = new Map(options.providers.map((provider) => [provider.id, provider]));
  // One check of an unconfirmed usage limit per provider at a time: the turn
  // checking it, until it ends or the hold runs out.
  const checking = new Map<ProviderId, NodeJS.Timeout>();

  const startCheck = (providerId: ProviderId): (() => void) => {
    const end = () => {
      const timer = checking.get(providerId);
      if (!timer) return;
      clearTimeout(timer);
      checking.delete(providerId);
    };
    const timer = setTimeout(end, LIMIT_CHECK_MAX_MS);
    timer.unref?.();
    checking.set(providerId, timer);
    options.log?.info("model turn runs to check an unconfirmed usage limit", {
      provider: providerId,
    });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      // A later check holds its own timer: this end must not release it.
      if (checking.get(providerId) === timer) end();
    };
  };

  const refreshAfterFailure = (provider?: AccountedProviderId): void => {
    void options.accounts.refresh(provider).catch((error) => {
      options.log?.warn("model accounts refresh after model resolution failure failed", {
        provider: provider ?? "all",
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const known = (providerId: ProviderId): ModelProvider => {
    const provider = providers.get(providerId);
    if (!provider) throw new Error(`Unknown model provider: ${providerId}`);
    return provider;
  };

  const factsOf = (reports: ModelAccountReports, tierModels?: TierModels) => ({
    openCodeModels: options.openCodeModels,
    providers: [...providers.keys()],
    reports,
    logins: { openai: options.codexLogins?.login() },
    tierModels,
    // Before any default is set, as on the first boot after an upgrade
    // before the accounts are read, the old order decides.
    defaultProvider: options.defaults?.current() ?? undefined,
  });

  const decide = (ask: ModelResolutionRequest, tierModels?: TierModels): ModelResolution => {
    const reports = options.accounts.read();
    // A check is over once the account no longer holds the limit, as when the
    // provider answered the checking turn, however long that turn still runs.
    for (const [providerId, timer] of checking) {
      if (reports[providerId]?.state === "usage_limit_reached") continue;
      clearTimeout(timer);
      checking.delete(providerId);
    }
    const outcome = resolveModel(ask, factsOf(reports, tierModels));
    if (!outcome.ok) {
      if (outcome.failure.kind !== "open_code_unavailable")
        refreshAfterFailure(refreshScope(outcome.failure));
      throw resolutionError(outcome.failure);
    }
    const resolution = { modelProvider: known(outcome.providerId), model: outcome.model };
    // The ask got past a limit only because the limit is unconfirmed.
    const checks =
      ask.unconfirmedLimit === "check" &&
      reports[outcome.providerId]?.state === "usage_limit_reached";
    if (!checks) return resolution;
    // Another turn checks it already: this one waits for its answer, refused.
    if (checking.has(outcome.providerId)) {
      const { unconfirmedLimit: _check, ...refused } = ask;
      return decide(refused, tierModels);
    }
    return { ...resolution, endLimitCheck: startCheck(outcome.providerId) };
  };

  return {
    assertOpenCodeReady(model, credits) {
      decide({
        kind: "exact",
        providerId: "opencode",
        model,
        ...(credits ? { credits: true as const } : {}),
      });
    },
    async resolve(request) {
      if (request.providerId && request.providerId !== "opencode") known(request.providerId);
      if (request.kind === "exact") return decide(request);
      // Tier models are read first, so the reports and the login this ask
      // reads are the ones current after the read.
      const tierModels = (await options.tierModels?.read()) ?? {};
      await options.defaults?.ready();
      return decide(request, tierModels);
    },
    async preview(request) {
      const tierModels =
        request.kind === "tier" ? ((await options.tierModels?.read()) ?? {}) : undefined;
      await options.defaults?.ready();
      const outcome = resolveModel(request, factsOf(options.accounts.read(), tierModels));
      return outcome.ok ? { providerId: outcome.providerId, model: outcome.model } : null;
    },
  };
}
