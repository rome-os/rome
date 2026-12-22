// The ways the Slack app connection's calls fail, each its own type, so a
// caller's type says which it must handle.

import { Data } from "effect";

/** Slack refused the workspace's token itself, or Rome Cloud no longer holds
 *  the workspace for this Rome: approving the app again fixes it. */
export class SlackCredentialRefused extends Data.TaggedError("SlackCredentialRefused")<{
  readonly code: string;
  readonly message: string;
}> {}

/** Slack or the Worker refused this request, for a reason in `code`. */
export class SlackRefused extends Data.TaggedError("SlackRefused")<{
  readonly code: string;
  readonly message: string;
}> {}

/** This Rome can't sign in to Rome Cloud: a passing fault of its link to
 *  Rome Cloud, retried, never a refused Slack credential, since approving the
 *  app again in Slack would not fix it. */
export class RomeCloudUnavailable extends Data.TaggedError("RomeCloudUnavailable")<{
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

export function romeCloudUnavailable(): RomeCloudUnavailable {
  return new RomeCloudUnavailable({
    message: "Rome can't reach Rome Cloud for Slack right now. It will try again.",
  });
}

export function tooSoon(retryAfterMs: number): SlackTooSoon {
  return new SlackTooSoon({ retryAfterMs, message: `Slack asked Rome to wait ${retryAfterMs}ms.` });
}

/** A refusal from the Worker or Rome Cloud, in words the guardian can read. */
export class SlackAppRefused extends Data.TaggedError("SlackAppRefused")<{
  readonly code: string;
  readonly message: string;
  /** The HTTP status. */
  readonly status: number;
}> {}

/** The Worker or Rome Cloud did not take this Rome's own token, or this Rome
 *  is not linked to Rome Cloud: its link to Rome Cloud, never Slack needing
 *  approval again. */
export class RomeCloudRejectedRome extends Data.TaggedError("RomeCloudRejectedRome")<{
  readonly code: string;
  readonly message: string;
  /** The HTTP status, 0 when nothing was asked. */
  readonly status: number;
}> {}

/** How a call to the Worker or Rome Cloud can fail. */
export type SlackCloudError = SlackAppRefused | RomeCloudRejectedRome | SlackUnreachable;

/** What the Slack app can't do now, in words an agent can act on, such as a
 *  chat it may not read or a read that must wait. */
export class SlackAppCannot extends Data.TaggedError("SlackAppCannot")<{
  readonly message: string;
}> {}

/** `message` as {@link SlackAppCannot}. */
export function cannot(message: string): SlackAppCannot {
  return new SlackAppCannot({ message });
}
