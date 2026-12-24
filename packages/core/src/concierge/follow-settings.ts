// What each person follows, one setting per source, and the rules that hold
// for all of it. A source is an opaque name here: who sends its items, and
// what it is, belongs to its sender.

import { type ConciergeFollowDelivery, type ConciergeFollowRules } from "@rome/api-types/concierge";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { resolveGuardianTimezone } from "../instance/timezone.js";
import { createLogger } from "../logger.js";
import { type ConciergeOwner, GUARDIAN_OWNER } from "../webchat/owner.js";
import { parseQuietHours } from "./alerts.js";

const log = createLogger("concierge-follow-settings");

/** The guardian setting that holds the rules, and the follows of before {@link FOLLOW_SETTINGS_KEY}. */
export const CONCIERGE_FOLLOWING_SETTING_KEY = "conciergeFollowing";
/** What each person follows: `{ [owner]: { [source]: setting } }`. */
export const FOLLOW_SETTINGS_KEY = "conciergeFollowSettings";
/** The follows that ended with their source, kept there before {@link FOLLOW_SETTINGS_KEY}. */
const RETIRED_KEY = "conciergeRetiredDelivery";

/** One person's setting for one source. At least one of `now` and `digest` is on. */
export interface FollowSetting extends ConciergeFollowDelivery {
  /** Nothing is taken from the source, and the rest is kept for when it is on again. */
  off?: true;
  /** The source is gone. What was already kept is still delivered. */
  ended?: true;
  /** The person's own words on what matters. */
  preference: string | null;
  /** What their choices at the source say, one line each, for triage beside `preference`. */
  guidance?: string[];
  /** Takes only what names this target, such as one mailbox's address. */
  target?: string;
  /**
   * The Concierge chat its alerts go to. Null is the guardian's main chat. A
   * chat that is archived or gone sends them to the owner's main chat.
   */
  chat: string | null;
  /** When it was made, epoch milliseconds. Absent when that was not kept. */
  createdAt?: number;
  /**
   * The topic chat whose archive moved it to the main chat, while it is still
   * there: restoring that chat can move it back. Dropped once it moves again.
   */
  movedFrom?: string;
  /**
   * What a follow of a service other than a mailbox kept. None can be followed
   * any more, so only one that service-follows.ts has yet to end or move has it.
   */
  service?: { account: string; kinds: string[]; options: Record<string, unknown> };
}

/**
 * Each person's settings by source. A source name has no colon: a source
 * followed at several targets has one setting per target, at `source:target`.
 */
export type FollowSettings = Record<ConciergeOwner, Record<string, FollowSetting>>;

/** A visitor's own rules, and the time zone their browser reported. */
export interface PersonRules extends Partial<ConciergeFollowRules> {
  timezone?: string;
}

/** The guardian's rules are the top-level fields; each visitor's sit under `people`. */
export interface StoredFollowing extends ConciergeFollowRules {
  people?: Record<string, PersonRules>;
  follows: FollowSettings;
}

/** The rules as stored, with the defaults for anything missing or out of bounds. */
export function parseFollowRules(value: unknown): ConciergeFollowRules {
  const stored = recordOf(value);
  return { quietHours: parseQuietHours(stored.quietHours) };
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const wordsOf = (value: unknown) => (typeof value === "string" && value ? value : null);
const stringsOf = (value: unknown) =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** A stored delivery; both on for none, or one that turns both off. */
function parseDelivery(value: unknown): ConciergeFollowDelivery {
  const { now, digest } = recordOf(value);
  return typeof now === "boolean" && typeof digest === "boolean" && (now || digest)
    ? { now, digest }
    : { now: true, digest: true };
}

function parseSetting(value: unknown): FollowSetting {
  const s = recordOf(value);
  const guidance = stringsOf(s.guidance);
  const service = s.service === undefined ? undefined : recordOf(s.service);
  return {
    ...parseDelivery(s),
    ...(s.off === true ? { off: true as const } : {}),
    ...(s.ended === true ? { ended: true as const } : {}),
    preference: wordsOf(s.preference),
    ...(guidance.length > 0 ? { guidance } : {}),
    ...(wordsOf(s.target) ? { target: s.target as string } : {}),
    chat: wordsOf(s.chat),
    ...(typeof s.createdAt === "number" && Number.isFinite(s.createdAt)
      ? { createdAt: s.createdAt }
      : {}),
    ...(wordsOf(s.movedFrom) ? { movedFrom: s.movedFrom as string } : {}),
    ...(service
      ? {
          service: {
            account: wordsOf(service.account) ?? "",
            kinds: stringsOf(service.kinds),
            options: recordOf(service.options),
          },
        }
      : {}),
  };
}

const parseSettings = (value: unknown): FollowSettings =>
  Object.fromEntries(
    Object.entries(recordOf(value)).map(([owner, sources]) => [
      owner,
      withMailboxKeys(
        Object.entries(recordOf(sources)).map(([key, setting]) => [key, parseSetting(setting)]),
      ),
    ]),
  );

/**
 * A mailbox's mail comes under its address in lower case, however it was
 * followed. An older Rome could keep one mailbox twice, in another case. The
 * one its mail went by stays: a follow before one that ended, then the one
 * under its exact address, then the one under the source's name.
 */
function withMailboxKeys(settings: [string, FollowSetting][]): Record<string, FollowSetting> {
  const mailboxOf = (key: string, { target }: FollowSetting) =>
    `${key.split(":", 1)[0]}:${target?.toLowerCase()}`;
  const rank = ([key, s]: [string, FollowSetting]) =>
    (s.ended ? 3 : 0) + (key === mailboxOf(key, s) ? 0 : key.includes(":") ? 2 : 1);
  const kept = new Map<string, [string, FollowSetting]>();
  for (const each of settings) {
    const mailbox = mailboxOf(...each);
    const other = kept.get(mailbox);
    if (!each[1].service && (!other || rank(each) < rank(other))) kept.set(mailbox, each);
  }
  return Object.fromEntries(
    settings.flatMap((each): [string, FollowSetting][] => {
      const [key, s] = each;
      if (s.service) return [each];
      if (kept.get(mailboxOf(key, s)) !== each) return [];
      const setting = s.target ? { ...s, target: s.target.toLowerCase() } : s;
      // One that ended leaves the source's name to the follow that comes next.
      return [[s.ended && s.target ? mailboxOf(key, s) : key.toLowerCase(), setting]];
    }),
  );
}

/** The mailboxes followed before {@link FOLLOW_SETTINGS_KEY}, whose options were guidance alone. */
const MAILBOXES = new Set(["google", "microsoft"]);

/** What triage reads of a mailbox while the person's own words say nothing. */
export const MAIL_GUIDANCE = ["Mail sent to: Me, or with me in cc"];

/**
 * What a mail follow with options says without them: the ones the person chose
 * go into their own words, and the default one stays guidance.
 */
export function wordsOfMailOptions(
  preference: string | null,
  options: Record<string, unknown>,
): Pick<FollowSetting, "preference" | "guidance"> {
  const directly = options.recipients === "to";
  const senders = stringsOf(options.vipSenders).filter((sender) => sender.trim());
  return {
    preference:
      [
        preference,
        directly ? "Mail sent to: Me directly" : null,
        senders.length > 0 ? `Always tell me about these senders: ${senders.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join("\n") || null,
    ...(directly ? {} : { guidance: MAIL_GUIDANCE }),
  };
}

/**
 * The follows kept before {@link FOLLOW_SETTINGS_KEY}, as settings. A
 * mailbox's options go into the person's own words, except the default one,
 * which stays guidance. Of two mailboxes followed at one source, the one
 * followed last has the source's name and the other its own.
 */
export function settingsOfLegacyFollows(following: unknown, retired: unknown): FollowSettings {
  const settings: FollowSettings = {};
  const add = (value: unknown, ended: boolean) => {
    const f = recordOf(value);
    const { source } = f;
    if (typeof source !== "string" || typeof f.target !== "string") return;
    const mailbox = MAILBOXES.has(source);
    const target = mailbox ? f.target.toLowerCase() : f.target;
    const kinds = stringsOf(f.kinds);
    const options = recordOf(f.options);
    const mine = (settings[wordsOf(f.owner) ?? GUARDIAN_OWNER] ??= {});
    const own = `${source}:${target}`;
    let named = mailbox || target === f.account ? source : own;
    const taken = mine[named];
    if (ended && taken) {
      // One that ended never takes the place of another, only its own beside it.
      if (taken.target === target || mine[own]) return;
      named = own;
    } else if (taken?.target && taken.target !== target) mine[`${source}:${taken.target}`] = taken;
    // For a mailbox followed once more, in another case, the last words hold.
    if (mailbox && named !== own) delete mine[own];
    mine[named] = parseSetting({
      ...parseDelivery(f.delivery),
      ...(kinds.length === 0 ? { off: true } : {}),
      ...(ended ? { ended: true } : {}),
      ...(mailbox
        ? wordsOfMailOptions(wordsOf(f.preference), options)
        : { preference: f.preference }),
      target,
      chat: f.chat,
      createdAt: f.createdAt,
      movedFrom: f.movedFrom,
      ...(mailbox ? {} : { service: { account: f.account, kinds, options } }),
    });
  };
  const age = (follow: unknown) => Number(recordOf(follow).createdAt ?? 0);
  const listed = (value: unknown) => {
    const { follows } = recordOf(value);
    return Array.isArray(follows) ? [...follows].sort((a, b) => age(a) - age(b)) : [];
  };
  for (const follow of listed(following)) add(follow, false);
  for (const follow of listed(retired)) add(follow, true);
  return Object.fromEntries(
    Object.entries(settings).map(([owner, mine]) => [owner, withMailboxKeys(Object.entries(mine))]),
  );
}

/**
 * The setting an item is under: the one of its own target, else its source's
 * when that takes every target or this one.
 */
export function settingOfItem(
  follows: FollowSettings,
  owner: ConciergeOwner,
  item: { source: string; target: string },
): FollowSetting | undefined {
  const mine = follows[owner];
  const own = mine?.[`${item.source}:${item.target}`];
  if (own) return own;
  // An address is one however the item has it.
  const mailbox = mine?.[`${item.source}:${item.target}`.toLowerCase()];
  if (mailbox && !mailbox.service) return mailbox;
  const setting = mine?.[item.source];
  return !setting?.target || setting.target.toLowerCase() === item.target.toLowerCase()
    ? setting
    : undefined;
}

/** Reads what is stored. Follows kept in the older form are read as settings, and nothing is written. */
export async function readFollowing(
  settings: Pick<SettingsRepository, "get">,
): Promise<StoredFollowing> {
  const [following, follows] = await Promise.all([
    settings.get<unknown>(CONCIERGE_FOLLOWING_SETTING_KEY),
    settings.get<unknown>(FOLLOW_SETTINGS_KEY),
  ]);
  const { people } = recordOf(following);
  return {
    ...parseFollowRules(following),
    ...(people ? { people: recordOf(people) as Record<string, PersonRules> } : {}),
    follows: follows
      ? parseSettings(follows)
      : settingsOfLegacyFollows(following, await settings.get<unknown>(RETIRED_KEY)),
  };
}

/** Where an owner is: the guardian's time zone setting, a visitor's reported zone, else the guardian's. */
export async function timezoneOfOwner(
  settings: Pick<SettingsRepository, "get">,
  owner: ConciergeOwner,
  stored?: StoredFollowing,
): Promise<string> {
  if (owner !== GUARDIAN_OWNER) {
    const zone = (stored ?? (await readFollowing(settings))).people?.[owner]?.timezone;
    if (zone) return zone;
  }
  return resolveGuardianTimezone(settings);
}

export type FollowStore = ReturnType<typeof createFollowStore>;

/** The one writer of the follow settings and rules. */
export function createFollowStore(settings: Pick<SettingsRepository, "get" | "set">) {
  const listeners = new Set<() => void>();
  const tellChanged = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        log.warn("following change listener failed", { error });
      }
    }
  };
  // Every change reads the whole setting and writes it back, so two at once
  // (two execute_action calls, chat and the API) would lose one. They take turns.
  let writes: Promise<unknown> = Promise.resolve();
  return {
    read: () => readFollowing(settings),
    /** Call it inside `exclusive`, with what was read there. */
    async write({ follows, ...rules }: StoredFollowing): Promise<void> {
      await settings.set(FOLLOW_SETTINGS_KEY, follows);
      // The follows of the older form stay as they were, for an older Rome.
      const older = recordOf(await settings.get<unknown>(CONCIERGE_FOLLOWING_SETTING_KEY));
      await settings.set(CONCIERGE_FOLLOWING_SETTING_KEY, { ...older, ...rules });
      tellChanged();
    },
    exclusive<T>(task: () => Promise<T>): Promise<T> {
      const next = writes.then(task);
      writes = next.catch(() => undefined);
      return next;
    },
    tellChanged,
    /** Calls `listener` after each write, and when how a follow shows changed. Returns the unsubscribe. */
    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
