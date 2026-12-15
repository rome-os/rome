// Usage events this instance reports to Rome Cloud.
// Contract: docs/concepts/rome-cloud.md#usage-reporting.

import type { AgentTurnStatus } from "@rome-os/app-runtime";
import type { ModelLoginKind } from "../agent/index.js";

/** Where the work came from. Subagent and fork turns take their root's kind. */
export type UsageKind = "chat" | "channel" | "app" | "routine" | "other";

/**
 * What set the work off: a person, a schedule, an event or webhook, or
 * an app's own code with no person behind it.
 */
export type UsageTrigger = "user" | "schedule" | "event" | "background" | "unknown";

export interface TurnUsageEvent {
  type: "turn";
  /** The Rome turn id. */
  eventId: string;
  kind: UsageKind;
  /** App Store listing id, `local` for an app from outside the store, or null. */
  appId: string | null;
  trigger: UsageTrigger;
  status: AgentTurnStatus;
  provider: string;
  model: string | null;
  /** The kind of login the turn ran on. Left out when Rome cannot tell. */
  loginKind?: ModelLoginKind;
  /** The provider's own turn id. Rome Cloud joins credit charges on it. */
  providerTurnId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** List-price estimate in microdollars, as a decimal string. Never a charge. */
  estimatedCostMicros: string | null;
  durationMs: number | null;
  occurredAt: string;
}

export interface ActionRunUsageEvent {
  type: "action_run";
  /** The root action execution id. */
  eventId: string;
  kind: "app" | "routine";
  appId: string | null;
  trigger: UsageTrigger;
  status: "success" | "error" | "cancelled";
  durationMs: number | null;
  occurredAt: string;
}

/** How the guardian signed in. */
export type LoginMethod = "password" | "onboard" | "oauth" | "rome_cloud" | "rome_cloud_native";

/** One guardian sign-in to this instance. */
export interface LoginUsageEvent {
  type: "login";
  eventId: string;
  kind: LoginMethod;
  occurredAt: string;
}

/**
 * One listening session of voice input on a Rome Cloud transcription session.
 * Sessions on the instance's own provider are not reported.
 */
export interface TranscriptionUsageEvent {
  type: "transcription";
  /** Rome Cloud's session id, which is also `sessionId`: one event per session. */
  eventId: string;
  kind: "voice_input";
  /** The session id Rome Cloud returned with the credential. */
  sessionId: string;
  provider: string;
  model: string;
  /** Seconds of audio sent to the provider, to a tenth. */
  seconds: number;
  /** `ended`, or the reason listening stopped. */
  status: string;
  /** Wall time from the start of listening to its end. */
  durationMs: number;
  occurredAt: string;
}

/**
 * One Rome Cloud speech session of voice conversation mode, reported once
 * after it expired. A session can serve several conversations.
 */
export interface SpeechUsageEvent {
  type: "speech";
  /** Rome Cloud's session id, which is also `sessionId`: one event per session. */
  eventId: string;
  kind: "voice_mode";
  /** The session id Rome Cloud returned with the credential. */
  sessionId: string;
  provider: string;
  model: string;
  /** Characters of the text the provider spoke: a sentence stopped before any of its audio came does not count. */
  characters: number;
  /** Seconds of audio the provider returned, to a tenth. */
  seconds: number;
  occurredAt: string;
}

export type UsageEvent =
  | TurnUsageEvent
  | ActionRunUsageEvent
  | LoginUsageEvent
  | TranscriptionUsageEvent
  | SpeechUsageEvent;

/** The kind of durable job that carries one usage event to Rome Cloud. */
export const USAGE_JOB_KIND = "usage.report";

/** A usage event as its job carries it. */
export interface QueuedUsage {
  event: UsageEvent;
  /** Fingerprint of the instance credential the event was recorded under. */
  credential: string;
}
