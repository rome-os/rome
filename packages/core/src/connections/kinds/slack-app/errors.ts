// The ways the Slack app connection's calls fail, each its own type, so a
// caller's type says which it must handle.

import { neverSent } from "../../http-call.js";
import { Data } from "effect";

/** Slack refused the workspace's token itself, or Rome Cloud no longer holds
 *  the workspace for this Rome: approving the app again fixes it. */
export class SlackCredentialRefused extends Data.TaggedError("SlackCredentialRefused")<{
  readonly code: string;
  readonly message: string;
}> {}

/** Slack, the Worker or Rome Cloud refused this request, for a reason in
 *  `code`. A refusal from the Worker or Rome Cloud is in words the guardian
 *  can read. */
export class SlackRefused extends Data.TaggedError("SlackRefused")<{
  readonly code: string;
  readonly message: string;
}> {}

/** This Rome can't sign in to Rome Cloud, Rome Cloud did not take its token,
 *  or it is not linked to Rome Cloud, as `code` says: a fault of its link to
 *  Rome Cloud, retried, never a refused Slack credential, since approving the
 *  app again in Slack would not fix it. */
export class RomeCloudUnavailable extends Data.TaggedError("RomeCloudUnavailable")<{
  readonly code: string;
  readonly message: string;
}> {}

/** Nothing answered the request in time. */
export class SlackUnreachable extends Data.TaggedError("SlackUnreachable")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** Slack refused a read as too soon after the last and asked Rome to wait
 *  `retryAfterMs`. */
export class SlackTooSoon extends Data.TaggedError("SlackTooSoon")<{
  readonly retryAfterMs: number;
  readonly message: string;
}> {}

/** How a call that changes something can fail. */
export type SlackCallError =
  | SlackCredentialRefused
  | SlackRefused
  | RomeCloudUnavailable
  | SlackUnreachable;

/** How a read can fail: also refused as too soon, which the read gate waits
 *  out. */
export type SlackReadError = SlackCallError | SlackTooSoon;

/** Slack's codes for a token it refused, rather than the request. */
const CREDENTIAL_CODES = new Set([
  "account_inactive",
  "invalid_auth",
  "not_allowed_token_type",
  "not_authed",
  "token_expired",
  "token_revoked",
  "app_uninstalled",
  "tokens_revoked",
  "app_mismatch",
]);

/** A refusal with Slack's `code`, as a refused credential when it is one. */
export function slackRefusal(
  code: string,
  message = `Slack API request failed: ${code}`,
): SlackCredentialRefused | SlackRefused {
  return CREDENTIAL_CODES.has(code)
    ? new SlackCredentialRefused({ code, message })
    : new SlackRefused({ code, message });
}

/** Codes that leave open whether Slack did what it was asked. */
const OUTCOME_UNKNOWN =
  /^(http_5\d\d|internal_error|fatal_error|unreadable_answer|missing_message_id)$/;

/** Whether Slack may have done what the call that failed with `error` asked. */
export function mayHaveRun(error: SlackCallError): boolean {
  if (error instanceof SlackUnreachable) return neverSent(error) === null;
  return error instanceof SlackRefused && OUTCOME_UNKNOWN.test(error.code);
}

export function romeCloudUnavailable(code = "unauthorized"): RomeCloudUnavailable {
  return new RomeCloudUnavailable({
    code,
    message: "Rome can't reach Rome Cloud for Slack right now. It will try again.",
  });
}

export function tooSoon(retryAfterMs: number): SlackTooSoon {
  return new SlackTooSoon({ retryAfterMs, message: `Slack asked Rome to wait ${retryAfterMs}ms.` });
}

/** How a call to the Worker or Rome Cloud can fail. */
export type SlackCloudError = SlackRefused | RomeCloudUnavailable | SlackUnreachable;

/** What the Slack app can't do now, in words an agent can act on, such as a
 *  chat it may not read or a read that must wait. */
export class SlackAppCannot extends Data.TaggedError("SlackAppCannot")<{
  readonly message: string;
}> {}

/** `message` as {@link SlackAppCannot}. */
export function cannot(message: string): SlackAppCannot {
  return new SlackAppCannot({ message });
}
