/**
 * Read-only copy for the Connection detail page's slot cards.
 *
 * Each slot renders as a card (see `connection-slot-card.tsx`) whose title,
 * subtitle, enablement bullets and (where warranted) privacy note are all
 * hand-written per service — the internal Talk/Act/Watch taxonomy never surfaces.
 *
 * What a slot lets the agent do — its bullets and privacy note — comes from
 * core, already in the language the dashboard shows: each kind's `about` on
 * `GET /api/connections` (its account's, for a bot whose lines name it), and
 * the Composio account's beside its status. The dashboard keeps no copy of
 * those words, so it says what the iOS and Android apps say.
 *
 * The title and subtitle stay dashboard copy, under
 * `connections.cards.<service>.<slot>`:
 *   - `title` / `titleFallback` — the card's slot title. Services whose connected
 *     identity is not the title (Telegram/Discord bots show `@identity` as the
 *     title and fall back to `titleFallback` before connecting) carry both.
 *   - `subtitle` — a short "how you add it" line under the title.
 *
 * Shared card headings ("This connection lets your agent" etc.) and the
 * "Available to add" label live under `connections.headings.*`.
 */

import type { ConnectionSlot } from "@/lib/connection-cards";

/**
 * A resolved copy line: the settings-namespace i18n key plus optional
 * interpolation params. The consumer renders it with `t(key, params)`.
 */
export interface CopyDescriptor {
  key: string;
  params?: Record<string, string>;
}

/** The resolved copy for one slot card. */
export interface SlotCardCopy {
  /** The card title key. Null when the connected identity is the title. */
  title: CopyDescriptor | null;
  /** The short "how to add it" subtitle. Null when there is none. */
  subtitle: CopyDescriptor | null;
  /** The plain-language enablement bullets, in render order, as core wrote them. */
  bullets: string[];
  /** The lock-box reassurance line as core wrote it, or null when none is warranted. */
  privacyNote: string | null;
}

/**
 * Slots whose title is the connected identity. Before the identity is known
 * the title reads from `titleFallback` instead.
 */
const IDENTITY_SLOTS = new Set(["telegram.bot", "line.bot", "discord.bot"]);

/**
 * Resolve the full copy for one slot card. `identityKnown` selects the
 * identity title vs. the fallback title for slots that carry both.
 */
export function slotCardCopy(
  service: string,
  slot: Pick<ConnectionSlot, "key" | "about">,
  identityKnown: boolean,
): SlotCardCopy {
  const slotKey = `${service}.${slot.key}`;
  const base = `connections.cards.${service}.${slot.key}`;
  const usesIdentity = IDENTITY_SLOTS.has(slotKey);

  // Identity slots keep the connected identity as the title; only their
  // fallback (pre-connect) copy names the slot. Every other slot has a
  // static `title`.
  const title: CopyDescriptor | null = usesIdentity
    ? identityKnown
      ? null
      : { key: `${base}.titleFallback` }
    : { key: `${base}.title` };

  const subtitle: CopyDescriptor | null = SUBTITLE_SLOTS.has(slotKey)
    ? { key: `${base}.subtitle` }
    : null;

  return {
    title,
    subtitle,
    bullets: slot.about?.lines ?? [],
    privacyNote: slot.about?.note ?? null,
  };
}

/**
 * Slots that carry a `subtitle` key. Only Telegram's bot: a single-slot
 * connection renders its card bare (see `SoleSlotScope`), and a bare card
 * drops the subtitle, so a subtitle elsewhere would rarely reach the screen.
 */
const SUBTITLE_SLOTS = new Set(["telegram.bot"]);
