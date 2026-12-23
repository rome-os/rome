// The ways the Discord app connection's calls fail, each its own type, so a
// caller's type says which it must handle.

import { Data } from "effect";

/** Rome Cloud or the Worker did not take this Rome's token, or this Rome is
 *  not linked to Rome Cloud: connecting again fixes it. */
export class DiscordAppCredentialRefused extends Data.TaggedError("DiscordAppCredentialRefused")<{
  readonly code: string;
  readonly message: string;
  /** The HTTP status, 0 when nothing was asked. */
  readonly status: number;
}> {}

/** Discord, the Worker or Rome Cloud refused this request, in words the
 *  guardian can read. */
export class DiscordAppRefused extends Data.TaggedError("DiscordAppRefused")<{
  readonly code: string;
  readonly message: string;
  /** The HTTP status, 0 when nothing was asked. */
  readonly status: number;
}> {}

/** Nothing answered the request in time. */
export class DiscordAppUnreachable extends Data.TaggedError("DiscordAppUnreachable")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export type DiscordAppRefusal = DiscordAppCredentialRefused | DiscordAppRefused;
export type DiscordAppError = DiscordAppRefusal | DiscordAppUnreachable;

export function isDiscordAppRefusal(error: unknown): error is DiscordAppRefusal {
  return error instanceof DiscordAppCredentialRefused || error instanceof DiscordAppRefused;
}

/** What each refusal means for the guardian. */
function wordsFor(code: string, status: number): string {
  switch (code) {
    case "not_enrolled":
      return "Rome's Discord bot needs this Rome linked to Rome Cloud. Link it in Settings, then try again.";
    case "invalid_deposit_url":
      return "Rome can't receive Discord messages yet. Try again in a minute.";
    case "discord_unavailable":
    case "gateway_unconfigured":
      return "Discord is unavailable right now. Try again later.";
    case "not_bound":
      return "Rome is no longer in that Discord server.";
    case "not_member":
      return "You are no longer in that Discord server, so Rome does not post there.";
    case "channel_unavailable":
      return "Rome can't see that Discord channel any more.";
    case "rate_limited":
    case "http_429":
      return "Discord asked Rome to slow down. Try again in a minute.";
    case "route_denied":
      return "Rome's Discord bot can't do that.";
    // Discord's own answers, passed on by the proxy.
    case "http_401":
      return "Discord did not accept Rome's bot right now. Try again later.";
    case "http_403":
      return "Rome's Discord bot isn't allowed to do that there. A server admin can give it the permission.";
    case "http_404":
      return "That Discord message or channel is gone.";
    default:
      return status === 401
        ? "Rome Cloud did not accept this Rome. Link it again in Settings."
        : `Discord's service answered ${status || "nothing"} (${code}).`;
  }
}

/** This Rome's token was not taken, as `code` says. */
export const credentialRefusal = (code: string, status: number) =>
  new DiscordAppCredentialRefused({ code, message: wordsFor(code, status), status });

/** The refusal `code` with `status`. A 401 that Discord itself gave, through
 *  the proxy (`http_401`), is about the bot, not this Rome's token. */
export function refusal(code: string, status: number): DiscordAppRefusal {
  return (status === 401 && code !== "http_401") || code === "not_enrolled"
    ? credentialRefusal(code, status)
    : new DiscordAppRefused({ code, message: wordsFor(code, status), status });
}
