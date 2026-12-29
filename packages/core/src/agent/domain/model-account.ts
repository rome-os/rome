// The model provider account: whose subscription the agent's turns run under
// on the `subscription` login (model-login.ts). The account reports its own availability, with the status
// and usage it read it off, and Rome derives none of it: a turn the provider
// refuses is learned by the provider's adapter and shows in the account's
// next report. Getting and taking back the login that leads to the account is
// model-login.ts.
//
// Rome never acts or chats as this account, so it is not a connection
// (docs/design/connections.md), and the guardian signing in to Rome is a
// different act, so the port's operations say authorize and revoke. The one
// exception is the status field `loggedIn`, which keeps the name the dashboard
// reads today. docs/domains/agents.md carries the language.

import type { ModelAccountReport } from "./model-account-report.js";

/** The provider's subscription tier, as the provider reports it. */
export type ModelPlanType =
  | "free"
  | "go"
  | "plus"
  | "pro"
  | "prolite"
  | "team"
  | "self_serve_business_usage_based"
  | "business"
  | "enterprise_cbp_usage_based"
  | "enterprise"
  | "edu"
  | "unknown";

/** What the provider says about the account: whether Rome is authorized, how, and as whom. */
export interface ModelAccountStatus {
  loggedIn: boolean;
  authMode?: "chatgpt" | "apikey" | null;
  planType?: ModelPlanType;
  email?: string;
  authMethod?: string;
  accountType?: string;
  needsReauth?: boolean;
  /** The models the plan does not allow, when the provider withholds some. Absent means none. */
  modelsDenied?: readonly string[];
  /**
   * Whether the provider limits the account's usage, as it does a
   * subscription and not an account billed per use. Absent reads as limited.
   */
  usageLimited?: boolean;
}

/** One of the provider's rolling usage windows. */
export interface ModelUsageWindow {
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
}

/** A usage window of any other length than five hours or seven days, such as ChatGPT Free's 30 days. */
export interface ModelOtherUsageWindow extends ModelUsageWindow {
  durationMinutes: number;
}

/** The account's usage against the provider's limits, as last read. */
export interface ModelAccountUsage {
  checkedAt: string;
  source: string;
  fiveHour?: ModelUsageWindow;
  sevenDay?: ModelUsageWindow;
  /** Absent when every window is one of the two above. */
  otherWindows?: ModelOtherUsageWindow[];
  error?: string;
  /** Live Codex credit availability, excluding workspace spending limits. */
  creditsAvailable?: boolean;
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    balance?: string;
  };
}

/** Every window the usage reports, whatever its length. */
export function usageWindows(usage: ModelAccountUsage): ModelUsageWindow[] {
  return [usage.fiveHour, usage.sevenDay, ...(usage.otherWindows ?? [])].filter(
    (window) => window !== undefined,
  );
}

/** How the guardian authorizes Rome: in a browser, or by typing a device code. */
export type ModelAuthorizationMode = "browser" | "device";

/** An authorization in progress, or none. */
export interface ModelAuthorizationState {
  running: boolean;
  mode: ModelAuthorizationMode | null;
  userCode: string | null;
  verificationUrl: string | null;
  lastError: string | null;
}

/** A browser authorization the provider started: the URL the guardian opens. */
export interface ModelBrowserAuthorization {
  authorizationId: string;
  authUrl: string;
}

/** A device-code authorization the provider started: the code and where to enter it. */
export interface ModelDeviceAuthorization {
  authorizationId: string;
  userCode: string;
  verificationUrl: string;
}

/**
 * The model provider account as this context reads it. Model accounts
 * read it and remember the answer; the agent run never calls it. The adapter in infrastructure/ implements it on the
 * provider's own process.
 */
export interface ModelAccount {
  /**
   * Whether a run can use the provider now and why not, with the status and
   * usage it was read off. Rejects when the account could not be read at all.
   */
  report(): Promise<ModelAccountReport>;
  /** Fires when the account's report may have changed; returns the unsubscribe. */
  onChanged(listener: () => void): () => void;
  /**
   * The models the provider refused to the login, known now, before the
   * report that carries them: a retry right after a refusal must not ask for
   * the model again. Absent where the plan alone says what it withholds.
   */
  modelsDeniedNow?(): readonly string[] | undefined;
  close(): void;
}
