// What a turn with limited tools may call. Contract: docs/design/access.md.

import type { ThreadContext } from "@rome-os/app-runtime";

/** The history read, which a turn with limited tools may make of its own chat only. */
export const HISTORY_ACTION = "system:fetch_channel_history";

/**
 * The actions a turn of each limited tier may call, by canonical name; it may
 * call no other. A community account's turn reads its own chat's history. A
 * turn an outside event started also reads the collected mail it tells of and
 * what the Concierge follows.
 */
export const LIMITED_TIER_ACTIONS: Readonly<Record<"community" | "event", readonly string[]>> = {
  community: [HISTORY_ACTION],
  event: [
    HISTORY_ACTION,
    "core:source_records_query",
    "core:source_record_detail",
    "core:concierge_following_list",
  ],
};

/**
 * Why a turn with limited tools may not make this history read, or null when
 * it may: it reads only the chat the turn runs in, on that chat's channel.
 */
export function historyReadRefusal(
  args: Record<string, unknown>,
  thread: ThreadContext | undefined,
): string | null {
  const here = thread?.threadId;
  const sameChat =
    here !== undefined &&
    args.threadId === here &&
    (args.channel === undefined || args.channel === thread?.channel) &&
    args.platform === undefined;
  return sameChat
    ? null
    : `In this turn you may read only this chat's history: pass channel "${thread?.channel ?? ""}" and threadId "${here ?? ""}".`;
}
