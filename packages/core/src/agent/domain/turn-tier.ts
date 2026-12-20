// A turn's tier: what its tools may reach, from who or what started it.
// Contract: docs/design/access.md.

import type { TurnActor } from "./turn-facts.js";

/**
 * - `team`: the guardian or a member asked, in their own words.
 * - `rome`: work Rome started itself or for its owner, such as a task's report.
 * - `community`: a community account asked.
 * - `event`: something from outside started it, such as a mail alert.
 */
export type TurnTier = "team" | "rome" | "community" | "event";

/**
 * What started a turn no person asked for, when that decides its tier.
 * `event`: something from outside. `continuation`: Rome carrying on earlier
 * work, such as a retry, a reminder or a recovery, which runs at the tier of
 * the work it carries on ({@link continuationTier}).
 */
export type TurnOrigin = "event" | "continuation";

const RANK: Readonly<Record<TurnTier, number>> = { community: 0, event: 1, rome: 2, team: 3 };

/** The tier of one input, from who asked and what started it. */
export function tierOf(actor: TurnActor | undefined, origin?: TurnOrigin): TurnTier {
  if (actor?.kind === "community") return "community";
  // A continuation whose work is not known is limited, never full.
  if (origin === "event" || origin === "continuation") return "event";
  if (actor?.kind === "guardian" || actor?.kind === "visitor") return "team";
  // Only work no one started is Rome's own; any other caller, such as an
  // anonymous one, is limited.
  return actor === undefined ? "rome" : "event";
}

/**
 * The tier a continuation runs at: that of the work it carries on, the last
 * turn of its session that was not a continuation. Work of a limited tier
 * keeps it; full work takes the tier of who the continuation acts for; work
 * that is not known is limited.
 */
export function continuationTier(work: TurnTier | null, actor: TurnActor | undefined): TurnTier {
  if (work === null) return "event";
  if (isLimitedTier(work)) return work;
  return tierOf(actor);
}

/** The tier of a turn that holds every one of `tiers`: the lowest of them. */
export function lowestTier(tiers: readonly TurnTier[]): TurnTier {
  return tiers.reduce<TurnTier>((low, tier) => (RANK[tier] < RANK[low] ? tier : low), "team");
}

/** Whether a turn of `tier` runs with limited tools: no shell, no files, a short list of actions. */
export function isLimitedTier(tier: TurnTier): tier is "community" | "event" {
  return tier === "community" || tier === "event";
}

/** The tools that find and call actions, whose own list a limited turn reads. */
const ACTION_TOOLS = ["list_actions", "read_action", "search_actions", "execute_action"];

/**
 * The Rome tools a turn with limited tools may call; it may call no other.
 * Each that reads anything holds the turn to its own chat. A community
 * account may pass words on to this chat's tasks; an outside event may not,
 * and may publish the brief it carries.
 */
const LIMITED_ROME_TOOLS: Readonly<Record<"community" | "event", ReadonlySet<string>>> = {
  community: new Set([
    ...ACTION_TOOLS,
    "say",
    "react",
    "ask_question",
    "show_card",
    "card_forward",
    "chat_list",
    "chat_read",
    "chat_send",
    "chat_stop",
  ]),
  event: new Set([
    ...ACTION_TOOLS,
    "say",
    "react",
    "ask_question",
    "show_card",
    "card_forward",
    "chat_list",
    "chat_read",
    "brief_publish",
  ]),
};

/** Whether a turn of `tier` may call Rome tool `name`. Every tool, unless its tools are limited. */
export function mayCallRomeTool(tier: TurnTier, name: string): boolean {
  return !isLimitedTier(tier) || LIMITED_ROME_TOOLS[tier].has(name);
}

/** Whether inputs of tiers `a` and `b` run with the same tools, so one may join a turn of the other. */
export function sameTools(a: TurnTier, b: TurnTier): boolean {
  return isLimitedTier(a) || isLimitedTier(b) ? a === b : true;
}

/**
 * The line a turn with limited tools opens with, so the agent knows its tools
 * are limited and what it may say (docs/design/access.md). Null for a
 * turn of any other tier.
 */
export function turnTierBlock(tier: TurnTier): string | null {
  return isLimitedTier(tier) ? `<turn_tier tier="${tier}"/>` : null;
}
