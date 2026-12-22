// The channels Rome's Slack app is a member of, by the names people use for
// them, so a chat can be named `#news` as well as by its id.

import type { ChatId } from "@rome-os/app-runtime";
import { Clock, Effect } from "effect";
import { cannot, type SlackAppCannot, type SlackReadError, SlackRefused } from "./errors.js";
import { type SlackChannel, SlackWebApi } from "./web-api.js";

/** How long a listing of the app's channels is reused before Slack is asked
 *  again. */
const MEMBER_CHANNELS_TTL_MS = 5 * 60 * 1000;
/** How old a listing may be before a name is resolved from a new one:
 *  someone may have just added the app with /invite, or renamed a channel
 *  and given its old name to another. */
const RELIST_AFTER_MS = 10 * 1000;
/** One page of Slack's listing, and how many pages a listing reads at most:
 *  a listing that would need more is refused, never taken as whole. 10,000
 *  channels is also as far as a directory page's cursor reaches. */
const PAGE = 200;
const MAX_PAGES = 50;

/** What a call that needs the channel scopes says when the workspace was
 *  connected before Rome's Slack app asked for them. */
export const REAPPROVE_FOR_CHANNELS =
  "Rome's Slack app may not see channels in this workspace yet: it was connected before the app asked for that. Ask the guardian to approve the app again from Slack in Settings › Connections.";

/** Slack's answer for a call the token holds no scope for. */
export function isMissingScope(error: unknown): boolean {
  return error instanceof SlackRefused && error.code === "missing_scope";
}

export class SlackMemberChannels {
  private cached: { at: number; channels: SlackChannel[] } | null = null;

  constructor(private readonly teamId: string) {}

  /** The channels the app is a member of, sorted by name. Fails with
   *  {@link REAPPROVE_FOR_CHANNELS} where the token holds no channel scope,
   *  and fails on a listing longer than it reads. */
  list(): Effect.Effect<SlackChannel[], SlackReadError | SlackAppCannot, SlackWebApi> {
    const self = this;
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (self.cached && now - self.cached.at < MEMBER_CHANNELS_TTL_MS) {
        return self.cached.channels;
      }
      const api = yield* SlackWebApi;
      const channels: SlackChannel[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const listed = yield* api
          .memberChannels(self.teamId, { limit: PAGE, ...(cursor ? { cursor } : {}) })
          .pipe(Effect.catchIf(isMissingScope, () => Effect.fail(cannot(REAPPROVE_FOR_CHANNELS))));
        channels.push(...listed.channels);
        cursor = listed.nextCursor;
        if (!cursor) break;
      }
      // A part of the listing would read as the whole, and a channel past it
      // as one the app is not a member of.
      if (cursor) {
        return yield* cannot(
          `Rome's Slack app is a member of more than ${PAGE * MAX_PAGES} channels, too many to list: name a channel by its id.`,
        );
      }
      channels.sort((a, b) => a.name.localeCompare(b.name));
      self.cached = { at: now, channels };
      return channels;
    });
  }

  /**
   * `chatId` with a channel's name in it, such as `#news` or
   * `#news:1700000000.000100`, made the channel's id. Any other chat id is
   * answered as it is. Fails on a name no channel the app is a member of has.
   * A listing older than {@link RELIST_AFTER_MS} is read again first, and
   * `fresh` reads it again whatever its age, as a send does: a renamed
   * channel's old name may now be another channel's.
   */
  resolve(
    chatId: string,
    { fresh = false }: { fresh?: boolean } = {},
  ): Effect.Effect<ChatId, SlackReadError | SlackAppCannot, SlackWebApi> {
    if (!chatId.startsWith("#")) return Effect.succeed(chatId as ChatId);
    const self = this;
    return Effect.gen(function* () {
      const separator = chatId.indexOf(":");
      const name = (separator === -1 ? chatId.slice(1) : chatId.slice(1, separator)).toLowerCase();
      const rest = separator === -1 ? "" : chatId.slice(separator);
      const now = yield* Clock.currentTimeMillis;
      if (fresh || (self.cached && now - self.cached.at >= RELIST_AFTER_MS)) self.cached = null;
      const named = (yield* self.list()).filter((channel) => channel.name === name);
      if (named.length === 0) {
        return yield* cannot(
          `Rome's Slack app is not a member of a channel named #${name}. Someone in Slack can add it with /invite, or name the channel by its id.`,
        );
      }
      if (named.length > 1) {
        return yield* cannot(
          `Rome's Slack app is a member of ${named.length} channels named #${name} (${named.map((channel) => channel.id).join(", ")}): name one by its id.`,
        );
      }
      return `${named[0]?.id}${rest}` as ChatId;
    });
  }
}
