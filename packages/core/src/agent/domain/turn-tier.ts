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
 * Where an input's tier comes from, which the caller that starts a turn
 * names once (docs/design/access.md):
 * - `actor`: the person who asked, in their own words; with no person, the
 *   code inside Rome that started it, which is Rome's own work.
 * - `rome`: work Rome started itself or for its owner.
 * - `event`: something from outside, such as a mail alert.
 * - `{ continues }`: Rome carrying on the turn `continues`, such as a retry,
 *   a reminder or a recovery, at the tier that turn ran at.
 */
export type TierSource = "actor" | "rome" | "event" | { readonly continues: string | null };

const RANK: Readonly<Record<TurnTier, number>> = { community: 0, event: 1, rome: 2, team: 3 };

/**
 * The tier of one input. A community account's input is always its own
 * tier. A continuation takes the tier its turn ran at, read from that turn's
 * record by `recorded`, and is limited when none is kept. A caller the
 * policy does not name, such as an anonymous one, is limited; Rome's own code
 * with no person behind it is Rome's own work. What comes in from outside
 * Rome's code, an app's call or an alert, names its source where it enters.
 */
export function tierOf(
  actor: TurnActor | undefined,
  source: TierSource = "actor",
  recorded: (turnId: string) => TurnTier | null = () => null,
): TurnTier {
  if (actor?.kind === "community") return "community";
  if (typeof source === "object") {
    return (source.continues === null ? null : recorded(source.continues)) ?? "event";
  }
  if (source === "rome" || source === "event") return source;
  if (actor === undefined) return "rome";
  return actor.kind === "guardian" || actor.kind === "visitor" ? "team" : "event";
}

/** The tier each turn ran at, kept for the retries and reminders that carry it on. */
export interface TurnTierRecords {
  /** The tier turn `turnId` ran at, or null when none is kept. */
  tierOf(turnId: string): TurnTier | null;
  /** Keeps the tier a turn starts at. A turn's first record stands. */
  record(turn: { turnId: string; sessionId: string; tier: TurnTier }): void;
}

/** Records kept in memory only, for a session no database backs. */
export function memoryTurnTiers(): TurnTierRecords {
  const tiers = new Map<string, TurnTier>();
  return {
    tierOf: (turnId) => tiers.get(turnId) ?? null,
    record: ({ turnId, tier }) => {
      if (!tiers.has(turnId)) tiers.set(turnId, tier);
    },
  };
}

/** Whether `value` names a tier, as a stored record does. */
export function isTurnTier(value: unknown): value is TurnTier {
  return value === "team" || value === "rome" || value === "community" || value === "event";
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
