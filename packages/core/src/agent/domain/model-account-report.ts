// Model provider availability: whether a run can use a provider now, and why
// not. The provider's account reports it (model-account.ts); the application
// layer remembers the answer and reads it again. This module holds the words
// and the few rules a reader of the remembered answer needs. The time is an
// argument. docs/domains/agents.md carries the language.

import { matchesModelAlias } from "./model-alias.js";
import type { ModelAccountStatus, ModelAccountUsage } from "./model-account.js";
import type { ProviderId } from "./model-port.js";

/** Expired and unauthorized outrank a usage limit: the limit is moot without a credential. */
export type ProviderAvailabilityState =
  | "available"
  | "unauthorized"
  | "expired"
  | "usage_limit_reached";

export interface ModelAccountReport {
  state: ProviderAvailabilityState;
  /** Available only because ChatGPT credits cover an exhausted subscription window. */
  requiresChatgptCredits?: boolean;
  /** When the usage limit ends, stated or assumed. Set only in usage_limit_reached. */
  usageLimitUntil?: string;
  /**
   * The limit is held from a refusal or an earlier read, and the usage could
   * not be read to confirm it, as when the provider's token expired while no
   * turn ran. Set only in usage_limit_reached.
   */
  usageLimitUnconfirmed?: true;
  /** The account's reports the availability was read off, kept as read. */
  account: ModelAccountStatus;
  usage?: ModelAccountUsage;
}

/** Providers with a Rome login. OpenCode availability belongs to each upstream model. */
export type AccountedProviderId = "anthropic" | "openai";

/**
 * A provider is absent until its account was read once, or when it has no
 * account (mock). A run treats an absent provider as available.
 */
export type ModelAccountReports = Partial<Record<ProviderId, ModelAccountReport>>;

/** The remembered availability as of `now`: a usage limit whose end has passed reads as available. */
export function currentReport(remembered: ModelAccountReport, now: Date): ModelAccountReport {
  if (remembered.state !== "usage_limit_reached") return remembered;
  if (Date.parse(remembered.usageLimitUntil ?? "") > now.getTime()) return remembered;
  return liftLimit(remembered);
}

/**
 * The reports as a turn that checks an unconfirmed usage limit reads them: a
 * limit the account cannot confirm reads as available, any other report as it is.
 */
export function withUnconfirmedLimitsLifted(reports: ModelAccountReports): ModelAccountReports {
  const lifted: ModelAccountReports = {};
  for (const [provider, report] of Object.entries(reports) as Array<
    [ProviderId, ModelAccountReport]
  >) {
    lifted[provider] = usageLimitUnconfirmed(report) ? liftLimit(report) : report;
  }
  return lifted;
}

/** The report holds a usage limit its account could not confirm with a usage read. */
export function usageLimitUnconfirmed(report: ModelAccountReport | undefined): boolean {
  return report?.state === "usage_limit_reached" && report.usageLimitUnconfirmed === true;
}

function liftLimit(report: ModelAccountReport): ModelAccountReport {
  const { usageLimitUntil: _until, usageLimitUnconfirmed: _unconfirmed, ...rest } = report;
  return { ...rest, state: "available" };
}

/** A run can use the provider: it is available, or Rome has not read it yet. */
export function providerUsable(report: ModelAccountReport | undefined): boolean {
  return report === undefined || report.state === "available";
}

/** The account is authorized, or Rome has not read it yet. */
export function providerAuthorized(report: ModelAccountReport | undefined): boolean {
  return report === undefined || (report.state !== "unauthorized" && report.state !== "expired");
}

/** Whether the account's plan allows the model: one its plan does not withhold. */
export function accountAllowsModel(account: ModelAccountStatus, model: string): boolean {
  // A refusal of the base Claude model also rules out its longer context window.
  const base = model.replace(/^(claude-.+)\[1m\]$/i, "$1");
  return !account.modelsDenied?.some(
    (denied) =>
      matchesModelAlias(model, denied) || (base !== model && matchesModelAlias(base, denied)),
  );
}
