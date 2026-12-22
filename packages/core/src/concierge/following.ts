import { BRIEF_SETTINGS_KEY, managedBriefOwners } from "./brief-schedules.js";
// What the Concierge follows for the guardian. What can be followed belongs to
// the connections: the connector app answers which services it connects and,
// for each one it can watch, its status, kinds and options
// (`connector:connector_watch_sources`), subscribes at the source
// (`connector:connector_watch_ensure`), and puts each raw event in the common shape
// (`connector:connector_watch_normalize`). Core never names a source. It keeps the
// follows and one event-bus routine per raw event a follow listens on. Events
// are batched, triaged by the `concierge-triage` agent (triage.ts), and what
// triage kept reaches the Concierge as quiet system turns: important ones after
// each batch, and digest ones at the guardian's digest times, each in the
// Concierge chat its follow reports to (alerts.ts).

import { withoutSessionActor } from "../access/session-actor.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  CONCIERGE_FOLLOW_DEFAULT_RULES,
  CONCIERGE_FOLLOW_MAX_DIGEST_TIMES,
  CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH,
  type ConciergeChatRef,
  type ConciergeFollowChange,
  type ConciergeFollowDelivery,
  type ConciergeFollowDto,
  type ConciergeConnectorsResponse,
  type ConciergeFollowKindDto,
  type ConciergeFollowOptionDto,
  type ConciergeFollowRules,
} from "@rome/api-types/concierge";
import type { TaskListFollowItem } from "@rome/api-types/task-list";
import type { ConnectionView } from "../api/routes/connections.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import type { Action } from "../apps/actions/types.js";
import type { AgentRunnerInterface } from "../core/types.js";
import type {
  ConciergeFollowItemRow,
  ConciergeFollowItemsRepository,
  InboxRow,
} from "../db/repositories/concierge-follow-items.js";
import { type RoutinesRepository, toRoutine } from "../db/repositories/routines.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import type { RoutineEngine } from "../routines/engine.js";
// Digest keys are `concierge-digest:<HH:mm>`; follow keys are
// `concierge-follow:<source>:<target>:<eventName>`.
import { DIGEST_KEY_PREFIX, FOLLOW_KEY_PREFIX } from "../routines/synced-routine-key.js";
import type { DeliveryAnswer } from "../events/deliveries.js";
import type { Event } from "../events/events.js";
import type { MailSubscriptions } from "./mail-subscriptions.js";
import { resolveGuardianTimezone } from "../instance/timezone.js";
import { createLogger } from "../logger.js";
import {
  FollowBatcher,
  ImportantDelivery,
  parseQuietHours,
  quietWindowEnd,
  guardianNow,
  renderDigestTurn,
  renderImportantTurn,
} from "./alerts.js";
import {
  agentViewOf,
  mergeConnectors,
  type ProviderService,
  type ProviderWatchSection,
} from "./connectors.js";
import { addressedToOf, cleanLabels } from "./event-shape.js";
import { optionValue, renderOptions } from "./follow-options.js";
import type { ConciergeService, DigestTaskNotes } from "./service.js";
import { type ConciergeOwner, GUARDIAN_OWNER, storedChatId } from "../webchat/owner.js";
import { MAIN_CHAT_NAME, mainChatIdOf } from "./main-chat.js";
import {
  type FollowEvent,
  MAX_EVENTS_PER_TRIAGE,
  runTriage,
  type TriageInput,
  type TriageRecordStore,
} from "./triage.js";

const log = createLogger("concierge-following");

/** The action each follow routine fires. */
export const CONCIERGE_FOLLOW_ACTION = "core:concierge_follow_event";
/** The action each digest routine fires. */
export const CONCIERGE_DIGEST_ACTION = "core:concierge_digest";
/** Delivered items are kept this long, so triage knows what was told. */
const KEEP_DELIVERED_MS = 30 * 24 * 60 * 60_000;
/** The most waiting events one batch takes; the rest are the next batch. */
const MAX_ROWS_PER_BATCH = 500;
/** What triage reads of what was told: this far back, and at most this many lines. */
const RECENTLY_TOLD_MS = 24 * 60 * 60_000;
const RECENTLY_TOLD_MAX = 20;
/** How long after boot the inbox is triaged and owed important items are delivered. */
const BOOT_DELIVERY_DELAY_MS = 60_000;
/**
 * The Concierge's own actions for what it follows. Explicit, so only an agent
 * that lists them (the Concierge) may call them. The model reaches them through
 * `execute_action`, whose allow-list is read at call time, so a running thread
 * picks them up without restarting.
 */
export const CONCIERGE_FOLLOWING_ACTIONS = {
  follow: "core:concierge_follow",
  unfollow: "core:concierge_unfollow",
  list: "core:concierge_following_list",
  configure: "core:concierge_following_configure",
} as const;
/** The guardian setting that holds the rules and the follows. */
export const CONCIERGE_FOLLOWING_SETTING_KEY = "conciergeFollowing";
/**
 * The mail event types read from the sources so far, kept so that mail
 * published after a restart, before the sources are read again, is taken.
 */
export const MAIL_TOPICS_SETTING_KEY = "mailCollectionTopics";
/** Who claims a shared subscription, for the connector's release (rome-os/rome#1658). */
const CONSUMER = "core:concierge";
/** Sources change with connections, so their list is reused for at most this long. */
const SOURCES_TTL_MS = 30_000;
/** How old the sources a turn's `<connections>` header lists may be before it starts a read. */
const HEADER_SOURCES_TTL_MS = 10 * 60_000;

type ActionOutcome = { status: string; data?: unknown; error?: string };

type WatchTrigger = { eventName: string; filter?: { field: string; equals: string }[] };

/** The actions one app provides watch through, qualified by the app's id. */
export interface WatchProvider {
  appId: string;
  actions: { sources: string; ensure: string; normalize: string; release: string };
  /** Shipped with Rome. Only such a provider may take over a gone source's follows. */
  firstParty?: boolean;
}

/**
 * The watch providers among the enabled apps: each app that declares
 * `watchProvider` in its manifest, with its action names qualified by its id.
 * Core never names a provider. Core runs these actions as the Concierge, so an
 * app whose four names are not all its own actions provides nothing.
 */
export function watchProvidersOf(
  apps: readonly {
    appId: string;
    firstParty?: boolean;
    manifest: { watchProvider?: WatchProvider["actions"] };
  }[],
  /** Who registered an action, as the action registry says. */
  ownerOf: (action: string) => { ownerType: string; ownerId: string } | undefined,
): WatchProvider[] {
  return apps.flatMap((app) => {
    const declared = app.manifest.watchProvider;
    if (!declared) return [];
    const isOwn = (name: string) => {
      const owner = ownerOf(name);
      return owner?.ownerType === "app" && owner.ownerId === app.appId;
    };
    const actions = {
      sources: `${app.appId}:${declared.sources}`,
      ensure: `${app.appId}:${declared.ensure}`,
      normalize: `${app.appId}:${declared.normalize}`,
      release: `${app.appId}:${declared.release}`,
    };
    const foreign = Object.values(actions).filter((name) => !isOwn(name));
    if (foreign.length > 0) {
      log.warn("watch provider names actions it does not have", { appId: app.appId, foreign });
      return [];
    }
    return [{ appId: app.appId, actions, ...(app.firstParty ? { firstParty: true } : {}) }];
  });
}

/**
 * What a provider's `sources` action answers: the services it connects itself,
 * and the watch section of each service it watches, with the raw events behind
 * each kind.
 */
export interface ProviderSources {
  services: ProviderService[];
  watch: ProviderWatchSectionWithTriggers[];
  /**
   * Sources it no longer lets anyone follow, each with its name as people
   * read it. Their follows end, once, with a notice (`retireFollows`). Only a
   * provider shipped with Rome may retire a source.
   */
  retires?: RetiredSource[];
}

/** A source a provider retired. */
export interface RetiredSource {
  source: string;
  label: string;
}

/** A provider's watch section, with the raw events behind each kind. */
export interface ProviderWatchSectionWithTriggers extends Omit<ProviderWatchSection, "kinds"> {
  kinds: (ConciergeFollowKindDto & { triggers: WatchTrigger[] })[];
}

/** A watch section, for following: its service is the follow's source. */
export interface WatchSource extends ProviderWatchSectionWithTriggers {
  source: string;
  provider: WatchProvider;
}

/** The kind of events `items` are, as their replies' label names it, when they are all one kind. */
function oneKind(
  items: readonly { source: string; kind: string }[],
  kindLabel: (source: string, kind: string) => string,
): string | null {
  const kinds = new Set(items.map((item) => kindLabel(item.source, item.kind)));
  return kinds.size === 1 ? ([...kinds][0] ?? null) : null;
}

const kindLabelsOf = (sources: WatchSource[]) => (source: string, kind: string) =>
  sources.find((s) => s.source === source)?.kinds.find((k) => k.kind === kind)?.label ?? kind;

/** One follow, as stored. */
/** Whose a follow is: the owner it records. One from before owners were kept is the guardian's. */
const ownerOfFollow = (follow: FollowRecord): ConciergeOwner => follow.owner ?? GUARDIAN_OWNER;

interface FollowRecord {
  source: string;
  target: string;
  account: string;
  /** The kinds on. */
  kinds: string[];
  options: Record<string, unknown>;
  preference: string | null;
  /**
   * The Concierge chat its alerts go to. Null is the guardian's main chat. A
   * chat that is archived or gone sends them to the owner's main chat.
   */
  chat: string | null;
  /**
   * Whose follow it is, kept on the follow so it outlives its chat. Absent on
   * follows made before owners were kept, which are their chat's owner's.
   */
  owner?: ConciergeOwner;
  /** When it was made, epoch milliseconds. Absent on follows made before it was kept. */
  createdAt?: number;
  /**
   * Where its items go. Absent, both are on: important items are told at
   * once and every kept item goes into the digest, as before it was kept.
   */
  delivery?: ConciergeFollowDelivery;
  /**
   * The topic chat whose archive moved it to the main chat, while it is still
   * there: restoring that chat can move it back. Dropped once it moves again.
   */
  movedFrom?: string;
}

/** `next`, without where an archive moved it from once it reports to another chat than `before`. */
const keepMovedFrom = (before: FollowRecord, next: FollowRecord): FollowRecord => {
  if (next.chat === before.chat || next.movedFrom === undefined) return next;
  const { movedFrom: _, ...moved } = next;
  return moved;
};

/** A visitor's own rules, and the time zone their browser reported. */
interface PersonRules extends Partial<ConciergeFollowRules> {
  timezone?: string;
}

/** The guardian's rules are the top-level fields; each visitor's sit under `people`. */
interface StoredFollowing extends ConciergeFollowRules {
  follows: FollowRecord[];
  people?: Record<string, PersonRules>;
}

export interface ConciergeFollowingDeps {
  onCollectorReady?(reconcile: () => void): void;
  /**
   * Stores a mail's metadata and answers its record key, or null when the
   * mail was published before its connection was made: an earlier connection's,
   * whose records went when it was disconnected.
   */
  collectMail?(
    source: string,
    account: string,
    event: Record<string, unknown>,
    publishedAt?: Date,
  ): string | null;
  /** Where mail is taken from the bus: each mail event is owed to the mail subscription until stored. */
  deliveries?: Pick<MailSubscriptions, "register" | "add" | "retryNow">;
  /** The mail event types kept under {@link MAIL_TOPICS_SETTING_KEY} before this boot. */
  mailTopics?: readonly string[];

  routines: Pick<
    RoutinesRepository,
    "create" | "findByKey" | "findById" | "listRoutines" | "deleteIfNoActiveRuns" | "update"
  >;
  routineEngine: Pick<RoutineEngine, "activate" | "deactivate">;
  actions: { register(action: Action): void };
  /** The apps that declare `watchProvider` in their manifest, read live. */
  providers(): WatchProvider[];
  /**
   * Runs an action as the Concierge. `omitFromRecord` names arguments whose
   * values the execution record leaves out, such as an event's payload.
   */
  runAction(
    name: string,
    args: Record<string, unknown>,
    options?: { omitFromRecord?: readonly string[]; whenWorkersBusy?: "queue" },
  ): Promise<ActionOutcome>;
  settings: Pick<SettingsRepository, "get" | "set">;
  /** Rome's connections and placeholders, as `GET /connections` lists them. */
  connections(): Promise<ConnectionView[]>;
  /** What triage kept, owed to the Concierge until delivered. */
  items: Pick<
    ConciergeFollowItemsRepository,
    | "receive"
    | "waiting"
    | "settle"
    | "forgetTriaged"
    | "known"
    | "owedToConcierge"
    | "owedToDigest"
    | "ownersOwedToDigest"
    | "markOffered"
    | "markDigested"
    | "recentImportant"
    | "prune"
    | "moveToMainChat"
    | "expireBriefItems"
  >;
  /** Runs the triage agent. */
  agentRunner: AgentRunnerInterface;
  /** Tells what else runs at an owner's local times that their zone moved. */
  timezoneMoved?: (owner: ConciergeOwner, timezone: string) => Promise<void>;
  /** Where triage runs are recorded, so Sessions shows them. */
  triageRecord?: TriageRecordStore;
  now?: () => number;
  /**
   * The chat whose turn called a follow action, when a turn did. Reads the
   * action's own context unless a test gives it.
   */
  callingChat?: () => string | null;
}

/**
 * The chat whose turn runs the current action, read from the action's
 * context: a dashboard chat by its thread, a chat on a connection by its id.
 */
function callingChatOfAction(): string | null {
  const context = actionExecutionContext.getStore()?.channelContext;
  if (context?.channel === "webchat") return context.threadId || null;
  return context?.romeSessionId ?? null;
}

/**
 * What the Concierge's actions and the connectors route reach. Each call acts
 * for one owner: that person's follows and rules, never another's.
 */
export interface ConciergeFollowing {
  /** Every service with its state, connect entry and capabilities (watch with the owner's follows), and the owner's rules. */
  list(owner?: ConciergeOwner): Promise<ConciergeConnectorsResponse>;
  /** Follows a target, or changes a follow that exists. Throws with what the source needs. */
  follow(change: ConciergeFollowChange, owner?: ConciergeOwner): Promise<ConciergeFollowDto>;
  /** Changes a follow that exists. Null when it does not. */
  configure(
    change: ConciergeFollowChange,
    owner?: ConciergeOwner,
  ): Promise<ConciergeFollowDto | null>;
  /**
   * Stops following. The subscription at the source stays: a GitHub webhook or
   * a Gmail trigger may serve other apps too (rome-os/rome#1658).
   */
  unfollow(source: string, target: string, owner?: ConciergeOwner): Promise<{ removed: boolean }>;
  rules(owner?: ConciergeOwner): Promise<ConciergeFollowRules>;
  /**
   * Whether `source` can be followed now, read fresh: `ready` once its
   * provider says so and, for a source with no target, its subscription
   * check passes; `waiting` while a provider lists it but it is not ready
   * yet; `none` when no provider lists it.
   */
  sourceStatus(source: string): Promise<"ready" | "waiting" | "none">;
  /** Whether `owner` follows anything at `source`. */
  isFollowing(source: string, owner: ConciergeOwner): Promise<boolean>;
  /** When `owner`'s quiet window `at` falls in ends, in their time zone, or null outside quiet hours. */
  quietUntil(at: number, owner: ConciergeOwner): Promise<number | null>;
  /** Changes the fields given and answers the rules as stored. */
  setRules(
    input: Partial<ConciergeFollowRules>,
    owner?: ConciergeOwner,
  ): Promise<ConciergeFollowRules>;
  /** Keeps a visitor's time zone, as their browser reports it. The guardian's is their own setting. */
  setTimezone(owner: ConciergeOwner, timezone: string): Promise<void>;
  /** Where an owner is: their time zone, else the guardian's. */
  timezone(owner: ConciergeOwner): Promise<string>;
  /** Subscribes every follow again, for one whose subscription another app removed. */
  reconcile(): Promise<void>;
  /**
   * Moves the follows and owed events of Concierge chat `chatId` to its
   * owner's main chat `to` (null for the guardian's). Answers how many follows
   * moved. `archived` marks each follow as moved by the chat's archive, so
   * restoring the chat can move it back.
   */
  moveToMainChat(chatId: string, to?: string | null, archived?: boolean): Promise<number>;
  /**
   * The follows of `owner` that archiving topic chat `chatId` moved to their
   * main chat `mainChat` (null for the guardian's) and that still report
   * there, with each source's label.
   */
  followsMovedFrom(
    chatId: string,
    mainChat: string | null,
    owner: ConciergeOwner,
  ): Promise<{ source: string; label: string; target: string }[]>;
  /**
   * Topic chat `chatId` is restored. The follows its archive moved to main
   * chat `mainChat` that still report there move back to it when `moveBack`
   * says so, and stay otherwise. Either way they are no longer marked as
   * moved. Answers how many moved back.
   */
  restoreToChat(
    chatId: string,
    mainChat: string | null,
    owner: ConciergeOwner,
    moveBack: boolean,
  ): Promise<number>;
  /**
   * The owner's follows whose alerts go to Concierge chat `chatId`, with the
   * times of the owner's digest while it still runs. Each follow's label and state come from the sources
   * read last, without waiting for them; when that read is stale another
   * starts, and `onChange` tells when it changes a follow's label or state. A follow of a
   * chat that is archived or gone counts as its owner's main chat's.
   */
  followsIn?(chatId: string, owner: ConciergeOwner): Promise<TaskListFollowItem[]>;
  /**
   * The services providers connect themselves (the connector's Composio
   * toolkits) that are connected, working or broken, from the sources read
   * last, without waiting for them; null before the first read ends. A read
   * older than ten minutes starts another in the background.
   */
  connectedServices?(): ProviderService[] | null;
  /**
   * Calls `listener` whenever a follow or the rules are written, or a read of
   * the sources changes a follow's label or state. Returns the unsubscribe.
   */
  onChange?(listener: () => void): () => void;
  /** What `owner` follows that reports to Concierge chat `chatId`, with each source's label. */
  followsOfChat(
    chatId: string,
    owner: ConciergeOwner,
  ): Promise<{ source: string; label: string; target: string }[]>;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether `rrule` fires once a day at its trigger's time: `FREQ=DAILY`, with at most `INTERVAL=1`. */
const isPlainDaily = (rrule: string | undefined): boolean => {
  const fields = (rrule ?? "")
    .toUpperCase()
    .replace(/^RRULE:/, "")
    .split(";")
    .filter((field) => field !== "INTERVAL=1");
  return fields.length === 1 && fields[0] === "FREQ=DAILY";
};

/** Digest times as given, checked: 1 to 6 different `HH:mm`, sorted. Null when they do not fit. */
function parseDigestTimes(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const times = [...new Set(value)];
  if (times.length === 0 || times.length > CONCIERGE_FOLLOW_MAX_DIGEST_TIMES) return null;
  if (!times.every((t): t is string => typeof t === "string" && HHMM.test(t))) return null;
  return times.sort();
}

/** The rules as stored, with the defaults for anything missing or out of bounds. */
export function parseFollowRules(value: unknown): ConciergeFollowRules {
  const stored = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    digestTimes: parseDigestTimes(stored.digestTimes) ?? CONCIERGE_FOLLOW_DEFAULT_RULES.digestTimes,
    quietHours: parseQuietHours(stored.quietHours),
  };
}

function parseFollows(value: unknown): FollowRecord[] {
  const raw = (value as { follows?: unknown } | null)?.follows;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const f = (item ?? {}) as Record<string, unknown>;
    if (typeof f.source !== "string" || typeof f.target !== "string") return [];
    return [
      {
        source: f.source,
        target: f.target,
        account: typeof f.account === "string" ? f.account : "",
        kinds: Array.isArray(f.kinds)
          ? f.kinds.filter((k): k is string => typeof k === "string")
          : [],
        options:
          f.options && typeof f.options === "object" && !Array.isArray(f.options)
            ? (f.options as Record<string, unknown>)
            : {},
        preference: typeof f.preference === "string" && f.preference ? f.preference : null,
        chat: typeof f.chat === "string" && f.chat ? f.chat : null,
        ...(typeof f.owner === "string" && f.owner ? { owner: f.owner } : {}),
        ...(typeof f.createdAt === "number" && Number.isFinite(f.createdAt)
          ? { createdAt: f.createdAt }
          : {}),
        ...(typeof f.movedFrom === "string" && f.movedFrom ? { movedFrom: f.movedFrom } : {}),
        ...(parseDelivery(f.delivery) ? { delivery: parseDelivery(f.delivery) } : {}),
      },
    ];
  });
}

/** A stored delivery, or undefined for none or one that turns both off. */
function parseDelivery(value: unknown): ConciergeFollowDelivery | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { now, digest } = value as Record<string, unknown>;
  if (typeof now !== "boolean" || typeof digest !== "boolean" || (!now && !digest)) {
    return undefined;
  }
  return { now, digest };
}

/** Where a follow's items go: both on unless it says otherwise. */
export const deliveryOf = (follow: { delivery?: ConciergeFollowDelivery }) =>
  follow.delivery ?? { now: true, digest: true };

/** Checks a change of the rules. Throws with what is wrong. */
export function validateRulesChange(input: Record<string, unknown>): Partial<ConciergeFollowRules> {
  const change: Partial<ConciergeFollowRules> = {};
  if (input.digestTimes !== undefined) {
    const times = parseDigestTimes(input.digestTimes);
    if (!times) {
      throw new Error(
        `digestTimes needs 1 to ${CONCIERGE_FOLLOW_MAX_DIGEST_TIMES} different HH:mm times, such as ["09:00", "18:00"]`,
      );
    }
    change.digestTimes = times;
  }
  if (input.quietHours !== undefined) {
    if (input.quietHours === null) change.quietHours = null;
    else {
      const quietHours = parseQuietHours(input.quietHours);
      if (!quietHours)
        throw new Error("quietHours needs start and end as different HH:mm times, or null");
      change.quietHours = quietHours;
    }
  }
  return change;
}

/** Checks option values against the source's options. Throws naming what fits. */
export function validateOptions(
  source: Pick<WatchSource, "source" | "options">,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const option = source.options.find((o) => o.key === key);
    if (!option) {
      const keys = source.options.map((o) => o.key).join(", ") || "none";
      throw new Error(`${source.source} has no option "${key}". Its options: ${keys}.`);
    }
    if (option.type === "boolean") {
      if (typeof value !== "boolean") throw new Error(`${key} must be true or false`);
      out[key] = value;
    } else if (option.type === "list") {
      const items = Array.isArray(value)
        ? value
        : typeof value === "string"
          ? value.split(",")
          : null;
      if (!items || items.some((item) => typeof item !== "string")) {
        throw new Error(`${key} must be a list of ${option.itemHint ?? "strings"}`);
      }
      out[key] = [...new Set(items.map((item) => (item as string).trim()).filter(Boolean))];
    } else {
      const values = option.values?.map((v) => v.value) ?? [];
      if (typeof value !== "string" || !values.includes(value)) {
        throw new Error(`${key} must be one of: ${values.join(", ")}`);
      }
      out[key] = value;
    }
  }
  return out;
}

/** Checks a change of where a follow's items go. Throws with what is wrong. */
export function validateDelivery(input: unknown): Partial<ConciergeFollowDelivery> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("delivery must be an object such as { now: false, digest: true }");
  }
  const out: Partial<ConciergeFollowDelivery> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key !== "now" && key !== "digest") {
      throw new Error(`delivery has no "${key}": it takes now and digest`);
    }
    if (typeof value !== "boolean") throw new Error(`delivery.${key} must be true or false`);
    out[key] = value;
  }
  return out;
}

/** How long after boot the follows are subscribed again, and how often after. */
const RECONCILE_DELAY_MS = 60_000;
const RECONCILE_INTERVAL_MS = 6 * 60 * 60_000;

const routineKey = (source: string, target: string, eventName: string) =>
  `${FOLLOW_KEY_PREFIX}${source}:${target}:${eventName}`;

const failure = (name: string, outcome: ActionOutcome) =>
  outcome.error ?? `${name} returned ${outcome.status}`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** An event as its connection put it in the common shape. */
type NormalizedEvent = Omit<FollowEvent, "target" | "account" | "at"> & Record<string, unknown>;

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, i * size + size),
  );

/**
 * What an owner reads once the follows of retired sources end: what is no
 * longer followed, that owed items still come in the next digest, and for
 * GitHub, what to ask for instead. Rome's own words, in the guardian's language.
 */
export function retiredNotice(
  ended: readonly string[],
  sources: ReadonlySet<string>,
  language: string | null,
): string {
  const zh = language?.startsWith("zh") === true;
  const lines = zh
    ? [
        `Rome 不再关注这些了：${ended.join("、")}。还没汇总的条目会在下一次汇总里照常给你。`,
        ...(sources.has("github")
          ? [
              "想继续知道 GitHub 的动静，可以跟我说「每天早上汇总我的 PR 和 issue」，或者「这个 PR 的 CI 跑完告诉我」。",
            ]
          : []),
      ]
    : [
        `Rome no longer follows these: ${ended.join(", ")}. Anything not yet in a digest still comes in the next one.`,
        ...(sources.has("github")
          ? [
              'To keep up with GitHub, ask me "Every morning, sum up my PRs and issues", or "Tell me when this PR\'s CI finishes".',
            ]
          : []),
      ];
  return lines.join("\n");
}

/** Starts delivery of followed events and registers the follow actions. Returns the stop. */
export function startConciergeFollowing(
  service: ConciergeService,
  deps: ConciergeFollowingDeps,
): () => void {
  const now = deps.now ?? (() => Date.now());
  const callingChat = deps.callingChat ?? callingChatOfAction;
  // The actions run in main, inside their execution's async context, which may
  // not call other actions. The connector's watch actions, and the queue's
  // timer that starts a Concierge turn, run in the context of boot instead.
  const outsideAction = AsyncLocalStorage.snapshot();
  const run = (
    provider: WatchProvider,
    action: keyof WatchProvider["actions"],
    args: Record<string, unknown>,
    options?: { omitFromRecord?: readonly string[]; whenWorkersBusy?: "queue" },
  ) => outsideAction(() => deps.runAction(provider.actions[action], args, options));

  /** A mailbox source Rome collects: one a provider shipped with Rome declares for collection. */
  const mailSource = (source: WatchSource) =>
    deps.collectMail !== undefined &&
    deps.deliveries !== undefined &&
    source.provider.firstParty === true &&
    source.collection === "mail";
  /**
   * The event types of mail sources. They only grow: a provider that fails to
   * answer lists no sources, and mail published meanwhile must still be taken.
   */
  const mailTopics = new Set(deps.mailTopics ?? []);
  const learnMailTopics = (watch: WatchSource[]) => {
    const before = mailTopics.size;
    for (const source of watch.filter(mailSource)) {
      for (const kind of source.kinds) {
        for (const trigger of kind.triggers) {
          try {
            deps.deliveries?.add(trigger.eventName);
            mailTopics.add(trigger.eventName);
          } catch (error) {
            // A watch can advance its cursor on startup. Keep this source
            // visible but prevent catch-up until a fresh read subscribes it.
            if (source.status === "ready") {
              source.status = "error";
              source.statusReason = "Mail collection could not subscribe to all events.";
            }
            log.warn("could not subscribe to mail topic", {
              topic: trigger.eventName,
              error: messageOf(error),
            });
          }
        }
      }
    }
    if (mailTopics.size === before) return;
    void deps.settings
      .set(MAIL_TOPICS_SETTING_KEY, [...mailTopics])
      .catch((error: unknown) =>
        log.warn("mail event types not kept", { error: messageOf(error) }),
      );
  };

  const readStored = async (): Promise<StoredFollowing> => {
    const value = await deps.settings.get(CONCIERGE_FOLLOWING_SETTING_KEY);
    const people = (value as { people?: unknown } | null)?.people;
    return {
      ...parseFollowRules(value),
      follows: parseFollows(value),
      ...(people && typeof people === "object"
        ? { people: people as Record<string, PersonRules> }
        : {}),
    };
  };
  const changeListeners = new Set<() => void>();
  const writeStored = async (next: StoredFollowing) => {
    await deps.settings.set(CONCIERGE_FOLLOWING_SETTING_KEY, next);
    tellChanged();
  };
  const tellChanged = () => {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch (error) {
        log.warn("following change listener failed", { error: messageOf(error) });
      }
    }
  };

  /** An owner's rules: the guardian's top-level ones, a visitor's own with the defaults. */
  const rulesOf = (stored: StoredFollowing, owner: ConciergeOwner): ConciergeFollowRules =>
    owner === GUARDIAN_OWNER
      ? parseFollowRules(stored)
      : parseFollowRules(stored.people?.[owner] ?? {});

  /** Where an owner is: the guardian's time zone setting, a visitor's reported zone, else the guardian's. */
  const timezoneOf = async (owner: ConciergeOwner, stored?: StoredFollowing): Promise<string> => {
    if (owner !== GUARDIAN_OWNER) {
      const zone = (stored ?? (await readStored())).people?.[owner]?.timezone;
      if (zone) return zone;
    }
    return resolveGuardianTimezone(deps.settings);
  };

  /** The follows of one owner. */
  const followsOf = (stored: StoredFollowing, owner: ConciergeOwner) =>
    stored.follows.filter((follow) => ownerOfFollow(follow) === owner);

  /**
   * The owner of the chat whose turn called a follow action; the guardian for
   * any other caller. A chat that is gone has no owner to act for.
   */
  const callingOwner = async (): Promise<ConciergeOwner> => {
    const calling = callingChat();
    if (!calling) return GUARDIAN_OWNER;
    const owner = await service.ownerOfChat(calling);
    if (owner === null) throw new Error(`No Concierge chat ${calling}`);
    return owner;
  };

  type SourcesRead = {
    at: number;
    services: ProviderService[];
    watch: WatchSource[];
    retired: RetiredSource[];
  };
  let sourcesCache: SourcesRead | null = null;
  /** The services of the last read every provider answered, which a turn's header lists. */
  let lastGoodServices: ProviderService[] | null = null;
  /** Every provider's services and watch sections, the first provider winning a shared service. */
  const readProviders = async (fresh = false, waitForWorker = false) => {
    if (!fresh && sourcesCache && now() - sourcesCache.at < SOURCES_TTL_MS) return sourcesCache;
    const services: ProviderService[] = [];
    const watch: WatchSource[] = [];
    const retired: RetiredSource[] = [];
    let failed = false;
    for (const provider of deps.providers()) {
      // Only a caller outside any action may wait for a worker, as the mail collector is.
      const options = waitForWorker ? { whenWorkersBusy: "queue" as const } : undefined;
      const outcome = await run(provider, "sources", {}, options).catch((error: unknown) => ({
        status: "error",
        error: messageOf(error),
      }));
      if (outcome.status !== "ok") {
        failed = true;
        log.warn("watch provider unavailable", {
          appId: provider.appId,
          error: (outcome as ActionOutcome).error,
        });
        continue;
      }
      const data = ((outcome as ActionOutcome).data ?? {}) as Partial<ProviderSources>;
      for (const service of Array.isArray(data.services) ? data.services : []) {
        if (!services.some((s) => s.service === service.service)) services.push(service);
      }
      for (const section of Array.isArray(data.watch) ? data.watch : []) {
        if (watch.some((s) => s.source === section.service)) continue;
        watch.push({ ...section, source: section.service, provider });
      }
      // Only a provider shipped with Rome may end the guardian's follows.
      for (const entry of provider.firstParty && Array.isArray(data.retires) ? data.retires : []) {
        if (typeof entry?.source !== "string" || retired.some((r) => r.source === entry.source)) {
          continue;
        }
        retired.push({
          source: entry.source,
          label: typeof entry.label === "string" && entry.label ? entry.label : entry.source,
        });
      }
    }
    learnMailTopics(watch);
    const previous = sourcesCache;
    // Only a read every provider answered is what the header lists: one that
    // could not answer, such as while the action workers are busy, would read
    // its toolkits as not connected. A read itself, which a connect checks,
    // answers only what this read found.
    if (!failed) lastGoodServices = services;
    sourcesCache = { at: now(), services, watch, retired };
    void tellIfFollowsChanged(previous, sourcesCache).catch((error: unknown) =>
      log.warn("follow change check failed", { error: messageOf(error) }),
    );
    return sourcesCache;
  };
  /**
   * A follow as the task list shows it, from sources read: its source's label,
   * and its state. `unavailable` while its source cannot deliver it, else
   * `off` with no kind on, else `active`. Before the first read, the stored
   * source and only `off` or `active`.
   */
  const followShownWith = (read: SourcesRead | null, follow: FollowRecord) => {
    if (!read) {
      return { label: follow.source, state: follow.kinds.length === 0 ? "off" : "active" } as const;
    }
    const source = read.watch.find((s) => s.source === follow.source);
    if (!source) return { label: follow.source, state: "unavailable" } as const;
    return {
      label: source.label,
      state: toDto(source, follow, { id: "", name: "", main: false }).state,
    };
  };
  /**
   * Tells the task lists when a new read of the sources changes how a follow
   * shows, so a client never works out from the connector list whether a
   * follow is delivered.
   */
  const tellIfFollowsChanged = async (before: SourcesRead | null, after: SourcesRead) => {
    const { follows } = await readStored().catch(() => ({ follows: [] as FollowRecord[] }));
    const changed = follows.some((follow) => {
      const was = followShownWith(before, follow);
      const is = followShownWith(after, follow);
      return was.label !== is.label || was.state !== is.state;
    });
    if (changed) tellChanged();
  };
  /** The sources read again in the background while their read is stale, one read at a time. */
  let refreshing: Promise<unknown> | null = null;
  const refreshSourcesIfStale = (maxAgeMs = SOURCES_TTL_MS) => {
    if (refreshing || (sourcesCache && now() - sourcesCache.at < maxAgeMs)) return;
    refreshing = readProviders(true)
      .catch((error: unknown) => log.warn("watch sources not read", { error: messageOf(error) }))
      .finally(() => {
        refreshing = null;
      });
  };
  const readSources = async (fresh = false): Promise<WatchSource[]> =>
    (await readProviders(fresh)).watch;
  /**
   * The gone sources whose follows this source takes over. Only a provider
   * shipped with Rome may claim them: another app's claim would take the
   * guardian's follows, with their preferences, into that app.
   */
  const replacedBy = (source: WatchSource) =>
    source.provider.firstParty ? (source.replaces ?? []) : [];

  const sourceOf = async (name: string, fresh = false) => {
    const sources = await readSources(fresh);
    // A source that is gone (`gmail`) follows through the one that replaced it.
    const found =
      sources.find((s) => s.source === name) ?? sources.find((s) => replacedBy(s).includes(name));
    if (!found) {
      const names = sources.map((s) => s.source).join(", ") || "none";
      throw new Error(
        `Rome cannot follow "${name}". Sources that can be followed: ${names}. ${CONCIERGE_FOLLOWING_ACTIONS.list} says what each one needs.`,
      );
    }
    return found;
  };

  const quietUntil = async (at: number, owner: ConciergeOwner) => {
    const stored = await readStored();
    const { quietHours } = rulesOf(stored, owner);
    if (!quietHours) return null;
    return quietWindowEnd(at, quietHours, await timezoneOf(owner, stored));
  };

  /** A chat a follow reports to, a live Concierge chat or a chat on a connection, or null. */
  const reportChat = async (chatId: string): Promise<ConciergeChatRef | null> => {
    const live = await service.conciergeChat(chatId);
    if (live) return live;
    const there = await service.connectionChat(chatId);
    return there ? { id: there.id, name: there.name, main: false } : null;
  };

  /** A chat a follow reports to as a list shows it; one that is gone or archived reads as its owner's main chat. */
  const chatRefOf = async (
    chatId: string | null,
    owner: ConciergeOwner,
  ): Promise<ConciergeChatRef> => {
    const live = chatId ? await reportChat(chatId) : null;
    if (live) return live;
    const main = mainChatIdOf(owner);
    return (await service.conciergeChat(main)) ?? { id: main, name: MAIN_CHAT_NAME, main: true };
  };

  /**
   * The stored form of a chat a change names, which must be one of `owner`'s
   * Concierge chats or a chat on a connection: null for the guardian's main
   * chat. Throws for any other chat.
   */
  const storedChatOf = async (chatId: string, owner: ConciergeOwner): Promise<string | null> => {
    const chat = await reportChat(chatId);
    if (!chat || (await service.ownerOfChat(chatId)) !== owner) {
      throw new Error(`No Concierge chat ${chatId}. Name one the following list shows.`);
    }
    return storedChatId(chat.id);
  };

  /** The chat a new follow reports to: the one asked for, else the chat that asked, else the owner's main chat. */
  const chatForNewFollow = async (
    asked: string | undefined,
    owner: ConciergeOwner,
  ): Promise<string | null> => {
    if (asked) return storedChatOf(asked, owner);
    const calling = callingChat();
    const chat = calling ? await reportChat(calling) : null;
    if (chat && (await service.ownerOfChat(chat.id)) === owner) return storedChatId(chat.id);
    return storedChatId(mainChatIdOf(owner));
  };

  /** The follow an item came through, by its source, target and owner. */
  const followOfItem = (
    follows: FollowRecord[],
    item: { source: string; target: string; ownerKey: string },
  ) =>
    follows.find(
      (f) =>
        f.source === item.source && f.target === item.target && ownerOfFollow(f) === item.ownerKey,
    );

  /**
   * The items to tell now: those whose follow is told only in the digest
   * are marked offered instead, so they wait for it.
   */
  const withoutDigestOnly = async (items: ConciergeFollowItemRow[]) => {
    const { follows } = await readStored();
    const digestOnly = items.filter((item) => {
      const follow = followOfItem(follows, item);
      return follow !== undefined && !deliveryOf(follow).now;
    });
    if (digestOnly.length === 0) return items;
    await deps.items.markOffered(
      digestOnly.map((item) => item.id),
      new Date(now()),
    );
    log.info("following important kept for the digest", { items: digestOnly.length });
    return items.filter((item) => !digestOnly.includes(item));
  };

  const delivery = new ImportantDelivery({
    now,
    quietUntil,
    owed: () => deps.items.owedToConcierge(),
    // One turn per Concierge chat, each counted against the hourly cap.
    groupOf: (item) => item.chatId ?? "",
    // Past the hourly cap the Concierge does not get them now; the digest still does.
    // A follow with no digest has nowhere else to put them: they stay owed
    // and go once the breaker closes.
    skip: async (items) => {
      const { follows } = await readStored();
      const waiting = items.filter((item) => {
        const follow = followOfItem(follows, item);
        return follow === undefined || deliveryOf(follow).digest;
      });
      if (waiting.length === 0) return;
      await deps.items.markOffered(
        waiting.map((item) => item.id),
        new Date(now()),
      );
    },
    send: async (queued, held) => {
      // A follow told only in the digest keeps its items there: offered, so
      // no turn starts for them, and still owed to the digest.
      const items = await withoutDigestOnly(queued);
      if (items.length === 0) return;
      // A chat that is gone or archived hands its items to their owner's main chat.
      const owner = items[0]?.ownerKey ?? GUARDIAN_OWNER;
      const chatId = await service.deliveryChat(items[0]?.chatId, owner);
      // The Concierge decides whether to tell each item now. Either way every
      // item also goes into the next digest.
      // Its input stays in the run's trace, so Sessions shows why it said what it said.
      const at = guardianNow(now(), await timezoneOf(items[0]?.ownerKey ?? GUARDIAN_OWNER));
      const kindLabel = kindLabelsOf(await readSources().catch(() => [] as WatchSource[]));
      const ran =
        chatId !== null &&
        (service.deliverImportant && !(await service.connectionChat(chatId))
          ? await service.deliverImportant(items, owner, chatId)
          : await service.runSystemTurn(chatId, renderImportantTurn(items, held, at, kindLabel), {
              quiet: true,
              inputLabel: `Following · important (${items.length})`,
              // Its replies are labelled with what it follows: the kind of
              // events, when they are all of one kind.
              inputSource: {
                type: "following",
                name: oneKind(items, kindLabel),
              },
              pushLevel: "active",
              tierSource: "event",
            }));
      // Items the Concierge never had stay owed, and the delivery tries again.
      if (!ran) throw new Error("the Concierge's important turn did not run to its end");
      await deps.items.markOffered(
        items.map((item) => item.id),
        new Date(now()),
      );
      const { follows } = await readStored();
      const nowOnly = items.filter((item) => {
        const follow = followOfItem(follows, item);
        return follow !== undefined && !deliveryOf(follow).digest;
      });
      await deps.items.markDigested(
        nowOnly.map((item) => item.id),
        new Date(now()),
      );
      log.info("following important", { items: items.length, held, delivered: true });
    },
  });

  /**
   * Triage of the inbox: every waiting event gets important, digest or ignore,
   * and the kept ones are stored. Each owner's events are triaged apart, with that
   * person's follows, what they were told and their time zone.
   */
  const triageInbox = async () => {
    const byOwner = new Map<ConciergeOwner, InboxRow[]>();
    for (const row of deps.items.waiting(MAX_ROWS_PER_BATCH)) {
      byOwner.set(row.ownerKey, [...(byOwner.get(row.ownerKey) ?? []), row]);
    }
    try {
      for (const [owner, rows] of byOwner) await triageFor(owner, rows);
    } finally {
      await delivery.deliver();
    }
  };

  const expireBriefBacklog = async (owner: ConciergeOwner) => {
    if (!managedBriefOwners(await deps.settings.get(BRIEF_SETTINGS_KEY)).legacyOwners.has(owner))
      await deps.items.expireBriefItems(owner, new Date(now() - 14 * 86400000));
  };

  const triageFor = async (owner: ConciergeOwner, rows: InboxRow[]) => {
    await expireBriefBacklog(owner);
    // Kept before the inbox recorded what was received.
    const known = await deps.items.known(
      rows.map((row) => row.eventId),
      owner,
    );
    deps.items.settle(
      rows.filter((row) => known.has(row.eventId)),
      [],
      new Date(now()),
    );
    // Each run settles its own events, so one that fails leaves only what follows it waiting.
    const fresh = rows.filter((row) => !known.has(row.eventId));
    for (const part of chunks(fresh, MAX_EVENTS_PER_TRIAGE)) await triageRun(owner, part);
  };

  let stopped = false;
  const triageRun = async (owner: ConciergeOwner, rows: InboxRow[]) => {
    const events = rows.map((row) => row.event as unknown as FollowEvent);
    const stored = await readStored();
    const follows = followsOf(stored, owner);
    const told = await deps.items.recentImportant(
      new Date(now() - RECENTLY_TOLD_MS),
      RECENTLY_TOLD_MAX,
      owner,
    );
    const timezone = await timezoneOf(owner, stored);
    const sources = await readSources().catch(() => [] as WatchSource[]);
    const kindLabel = kindLabelsOf(sources);
    const inRun = new Set(events.map((e) => `${e.source}:${e.target}`));
    const input: TriageInput = {
      // Triage judges the event, never whose follow it came through.
      events: events.map(({ owner: _owner, ...event }) => ({
        ...event,
        kind: kindLabel(event.source, event.kind),
      })),
      accounts: [...new Map(events.map((e) => [e.source, e.account])).entries()].map(
        ([source, account]) => ({ source, account }),
      ),
      follows: follows
        .filter((f) => inRun.has(`${f.source}:${f.target}`))
        .map(({ source, target, kinds, options, preference }) => ({
          source,
          target,
          kinds: kinds.map((kind) => kindLabel(source, kind)),
          // The guardian's wishes in words, from the catalog's declarations.
          options: renderOptions(sources.find((s) => s.source === source)?.options ?? [], options),
          preference,
        })),
      recentlyTold: told.map((item) => ({
        source: item.source,
        target: item.target,
        line: item.line,
        at: item.createdAt.toISOString(),
      })),
      now: guardianNow(now(), timezone),
    };
    const result = await runTriage(deps.agentRunner, input, { record: deps.triageRecord });
    // The shutdown closes the model under a running triage: its events wait for the next boot.
    if (result.error && stopped) throw new Error(`stopped during triage: ${result.error}`);
    if (result.error)
      log.warn("triage failed; its events go to the digest", {
        events: events.length,
        error: result.error,
      });
    const byId = new Map(events.map((e) => [e.id, e]));
    const chatOfFollow = new Map(follows.map((f) => [`${f.source}\u0000${f.target}`, f.chat]));
    const kept = [];
    for (const decision of result.decisions) {
      const event = byId.get(decision.id);
      if (!event) continue;
      if (decision.decision === "ignore") {
        log.info("follow event ignored", {
          source: event.source,
          kind: event.kind,
          reason: decision.reason,
        });
        continue;
      }
      // A follow with no digest has nowhere to put what is not important.
      const follow = followOfItem(follows, { ...event, ownerKey: owner });
      if (
        decision.decision === "digest" &&
        !decision.uncertain &&
        follow &&
        !deliveryOf(follow).digest
      ) {
        log.info("follow event ignored", {
          source: event.source,
          kind: event.kind,
          reason: "delivery",
        });
        continue;
      }
      kept.push({
        eventId: event.id,
        recordKey: event.recordKey,
        source: event.source,
        kind: event.kind,
        target: event.target,
        decision:
          decision.uncertain && follow && !deliveryOf(follow).digest
            ? "important"
            : decision.decision,
        reason: decision.reason,
        triageStatus:
          decision.reason === "triage failed"
            ? ("failed" as const)
            : decision.reason === "triage gave no decision"
              ? ("missing" as const)
              : decision.uncertain
                ? ("unsure" as const)
                : ("ok" as const),
        line: decision.uncertain ? `Not classified: ${decision.line}` : decision.line,
        url: event.url ?? null,
        // An event queued before its follow went reports to its owner's main
        // chat, never to another owner's.
        chatId: chatOfFollow.has(`${event.source}\u0000${event.target}`)
          ? (chatOfFollow.get(`${event.source}\u0000${event.target}`) ?? null)
          : storedChatId(mainChatIdOf(owner)),
        ownerKey: owner,
      });
    }
    const added = deps.items.settle(rows, kept, new Date(now()));
    // Important items of a follow told only in the digest wait for it, and
    // those of a follow with no digest leave it out.
    const settle = (test: (delivery: ConciergeFollowDelivery) => boolean) =>
      added
        .filter((item) => {
          const follow = followOfItem(follows, item);
          return item.decision === "important" && follow !== undefined && test(deliveryOf(follow));
        })
        .map((item) => item.id);
    const digestOnly = settle((d) => !d.now);
    if (digestOnly.length > 0) await deps.items.markOffered(digestOnly, new Date(now()));

    log.info("follow batch triaged", {
      events: events.length,
      important: added.filter((i) => i.decision === "important").length,
      digest: added.filter((i) => i.decision === "digest").length,
      ignored: events.length - kept.length,
    });
  };

  const batcher = new FollowBatcher({
    now,
    oldest: () => deps.items.waiting(1)[0]?.receivedAt.getTime() ?? null,
    flush: () => outsideAction(triageInbox),
  });

  /**
   * Hands an owner's owed digest to the Concierge as one turn in each chat that
   * has items or task notes, and an empty one in the main chat when nothing is
   * owed at all. A chat's items and notes are marked once its own turn ran to
   * its end, so one chat's failure leaves only its own owed.
   */
  const deliverDigest = async (owner: ConciergeOwner): Promise<{ items: number }> => {
    if (managedBriefOwners(await deps.settings.get("conciergeBriefs")).owners.has(owner))
      return { items: 0 };
    const allOwed = await deps.items.owedToDigest(owner);
    // A follow with no digest leaves its items out, whenever they were kept.
    const { follows: stored } = await readStored();
    const noDigest = allOwed.filter((item) => {
      const follow = followOfItem(stored, item);
      return follow !== undefined && !deliveryOf(follow).digest;
    });
    if (noDigest.length > 0) {
      await deps.items.markDigested(
        noDigest
          .filter((item) => item.decision !== "important" || item.offeredAt !== null)
          .map((item) => item.id),
        new Date(now()),
      );
    }
    const owed = allOwed.filter((item) => !noDigest.includes(item));
    const at = guardianNow(now(), await timezoneOf(owner));
    const kindLabel = kindLabelsOf(await readSources().catch(() => [] as WatchSource[]));
    // A chat that is gone or archived hands its items to the main chat.
    const resolved = new Map<string, string | null>();
    const perChat = new Map<string | null, ConciergeFollowItemRow[]>();
    for (const item of owed) {
      const key = item.chatId ?? "";
      if (!resolved.has(key)) resolved.set(key, await service.deliveryChat(item.chatId, owner));
      const chatId = resolved.get(key) ?? null;
      perChat.set(chatId, [...(perChat.get(chatId) ?? []), item]);
    }
    // A chat's digest also says which of its tasks to bring up again, and a
    // chat with such notes gets one even with no items. An archived chat's
    // tasks read as the main chat's, so their notes go there.
    const notes = new Map<string, DigestTaskNotes>();
    const chats = await service.listChats(owner).catch((error: unknown) => {
      log.warn("digest could not list the chats", { error: messageOf(error) });
      return [];
    });
    const chatIds = new Set([
      ...chats.map((chat) => chat.id),
      ...[...perChat.keys()].filter((id): id is string => id !== null),
    ]);
    for (const chatId of chatIds) {
      const read = await Promise.resolve()
        .then(() => service.digestTaskNotes(chatId, owner))
        .catch((error: unknown) => {
          log.warn("digest task notes failed", { chatId, error: messageOf(error) });
          return null;
        });
      if (!read?.text) continue;
      notes.set(chatId, read);
      if (!perChat.has(chatId)) perChat.set(chatId, []);
    }
    // An empty digest still runs, with count="0", so the person hears that
    // nothing new came in anywhere: no item and no task note in any chat.
    if (perChat.size === 0) perChat.set(await service.findChatId(owner), []);
    let delivered = 0;
    let turns = 0;
    for (const [chatId, items] of perChat) {
      let ok = false;
      const note = chatId === null ? undefined : notes.get(chatId);
      const turn = renderDigestTurn(items, at, kindLabel);
      const prompt = note ? `${turn}\n${note.text}` : turn;
      try {
        ok =
          chatId !== null &&
          (await outsideAction(() =>
            service.runSystemTurn(chatId, prompt, {
              quiet: true,
              inputLabel: `Following · digest (${items.length})`,
              inputSource: { type: "digest", name: null },
              // A digest is expected at its time, so it arrives without an alert.
              pushLevel: "passive",
              tierSource: "event",
            }),
          ));
      } catch (error) {
        log.warn("digest turn threw; its items stay owed", { chatId, error: messageOf(error) });
      }
      log.info("following digest", { chatId, items: items.length, delivered: ok });
      // A digest that did not run to its end leaves its items and notes for the next one.
      if (!ok) continue;
      await deps.items.markDigested(
        items.map((item) => item.id),
        new Date(now()),
      );
      if (note) {
        await service.markTaskNotesListed(note).catch((error: unknown) => {
          log.warn("failed to mark digest task notes listed", { chatId, error: messageOf(error) });
        });
      }
      delivered += items.length;
      turns++;
    }
    if (turns > 0) await deps.items.prune(new Date(now() - KEEP_DELIVERED_MS));
    return { items: delivered };
  };

  /** Follow routines made before they kept no payload stop keeping it. */
  const keepNoPayloads = async () => {
    for (const routine of await deps.routines.listRoutines()) {
      if (!routine.key?.startsWith(FOLLOW_KEY_PREFIX) || routine.keepTriggerPayload === false) {
        continue;
      }
      await deps.routines.update(routine.id, { keepTriggerPayload: false });
      if (routine.enabled) await reactivate(routine.id);
    }
  };

  /**
   * One digest routine per digest time of each person who follows anything
   * or is still owed items, such as those of follows that ended, in their own
   * time zone; none for anyone else. The guardian's keep their
   * keys (`concierge-digest:<time>`); a visitor's name their main chat.
   */
  const syncDigestRoutines = async () => {
    const stored = await readStored();
    const managed = managedBriefOwners(await deps.settings.get(BRIEF_SETTINGS_KEY));
    const owedOwners = await deps.items.ownersOwedToDigest().catch(() => [] as string[]);
    const owed: string[] = [];
    for (const owner of owedOwners) {
      await expireBriefBacklog(owner);
      if (managed.installed) continue;
      const items = await deps.items.owedToDigest(owner);
      if (
        items.some((item) => {
          const follow = followOfItem(stored.follows, item);
          return follow === undefined || deliveryOf(follow).digest;
        })
      )
        owed.push(owner);
    }
    // A follow with its digest off asks for none.
    const owners = [
      ...new Set([
        ...stored.follows.filter((f) => deliveryOf(f).digest).map(ownerOfFollow),
        ...owed,
      ]),
    ];
    const wanted = new Map<string, { owner: ConciergeOwner; localTime: string }>();
    for (const owner of owners) {
      if (managed.installed) continue;
      for (const localTime of rulesOf(stored, owner).digestTimes) {
        const key =
          owner === GUARDIAN_OWNER
            ? `${DIGEST_KEY_PREFIX}${localTime}`
            : `${DIGEST_KEY_PREFIX}${mainChatIdOf(owner)}:${localTime}`;
        wanted.set(key, { owner, localTime });
      }
    }
    for (const routine of await deps.routines.listRoutines()) {
      if (!routine.key?.startsWith(DIGEST_KEY_PREFIX)) continue;
      if (managed.oldKeys.has(routine.key)) continue;
      if (!wanted.has(routine.key)) await removeRoutine(routine.id);
    }
    for (const [key, { owner, localTime }] of wanted) {
      // The guardian's digest floats with the guardian's zone, as every
      // floating routine does. A visitor's is fixed to their own zone, and
      // rebuilt here whenever it changes.
      const trigger = {
        type: "schedule" as const,
        tzid: await timezoneOf(owner, stored),
        tzMode: owner === GUARDIAN_OWNER ? ("floating" as const) : ("fixed" as const),
        localTime,
        rrule: "FREQ=DAILY",
      };
      const args = owner === GUARDIAN_OWNER ? {} : { owner };
      const existing = await deps.routines.findByKey(key);
      const id = existing
        ? existing.id
        : await deps.routines.create({
            name: `Digest at ${localTime}`,
            key,
            // Shared by every chat of its owner.
            chatId: null,
            trigger,
            actionName: CONCIERGE_DIGEST_ACTION,
            args,
            // It acts for the person whose Concierge it serves, whoever's
            // request set the digest times.
            createdBy: { owner },
          });
      if (existing) await deps.routines.update(id, { trigger, args, enabled: true });
      await reactivate(id);
    }
  };
  const syncDigest = () =>
    syncDigestRoutines().catch((error: unknown) =>
      log.warn("digest routines not synced", { error: messageOf(error) }),
    );

  const reactivate = async (id: string) => {
    await deps.routineEngine.deactivate(id);
    const row = await deps.routines.findById(id);
    if (row?.enabled) await deps.routineEngine.activate(toRoutine(row));
  };

  const removeRoutine = async (id: string) => {
    const result = await deps.routines.deleteIfNoActiveRuns(id);
    if (result.status === "active-runs") {
      // A run is in flight; turn it off now, so it is gone for every later event.
      await deps.routines.update(id, { enabled: false });
    }
    await deps.routineEngine.deactivate(id);
  };

  /**
   * Mail follows have no routines: the mail subscription collects each mail
   * and hands it to them. Removes the ones made before it did.
   */
  const removeMailFollowRoutines = async (source: WatchSource) => {
    for (const routine of await deps.routines.listRoutines()) {
      if (routine.key?.startsWith(FOLLOW_KEY_PREFIX + source.source + ":"))
        await removeRoutine(routine.id);
    }
  };

  /**
   * Makes a target's routines match the kinds its follows have on: one per raw
   * event any of them listens on. Two people following one target share its
   * routines, and the event action hands each event to each follow.
   */
  const syncRoutines = async (
    source: WatchSource,
    follow: Pick<FollowRecord, "source" | "target">,
    follows: FollowRecord[],
  ) => {
    if (mailSource(source)) {
      await removeMailFollowRoutines(source);
      return;
    }
    const kindsOn = new Set(follows.flatMap((f) => f.kinds));
    const wanted = new Map<string, WatchTrigger>();
    for (const kind of source.kinds) {
      if (!kindsOn.has(kind.kind)) continue;
      for (const trigger of kind.triggers) {
        const filter = trigger.filter?.map((c) => ({
          field: c.field,
          equals: c.equals.replaceAll("{target}", follow.target),
        }));
        wanted.set(trigger.eventName, {
          eventName: trigger.eventName,
          ...(filter ? { filter } : {}),
        });
      }
    }
    const prefix = `${FOLLOW_KEY_PREFIX}${follow.source}:${follow.target}:`;
    for (const routine of await deps.routines.listRoutines()) {
      if (!routine.key?.startsWith(prefix)) continue;
      if (!wanted.has(routine.key.slice(prefix.length))) await removeRoutine(routine.id);
    }
    for (const trigger of wanted.values()) {
      const key = routineKey(follow.source, follow.target, trigger.eventName);
      const args = { source: follow.source, target: follow.target, eventName: trigger.eventName };
      const routineTrigger = { type: "event-bus" as const, ...trigger };
      const existing = await deps.routines.findByKey(key);
      let id: string;
      if (existing) {
        id = existing.id;
        await deps.routines.update(id, {
          args,
          trigger: routineTrigger,
          enabled: true,
          keepTriggerPayload: false,
        });
      } else {
        // An event's payload (a whole mail, say) stays out of the run history.
        id = await deps.routines.create({
          name: `Follow ${follow.target} (${source.label})`,
          key,
          // Shared by every owner who follows the target.
          chatId: null,
          trigger: routineTrigger,
          actionName: CONCIERGE_FOLLOW_ACTION,
          args,
          keepTriggerPayload: false,
          // One watcher serves every owner who follows this target, so it
          // acts for no one person. What it finds goes to each owner's own
          // Concierge chat, which is private to them.
          createdBy: { kind: "anonymous" },
        });
      }
      await reactivate(id);
    }
  };

  /**
   * Moves the follows of a source that is gone to the source that names it in
   * `replaces`, keeping each follow's chat, owner and preference, and the kinds
   * and options the new source has. A source with no target follows the
   * account it reads now, so its follows wait until it names one, the moved
   * follow takes that account, and an owner keeps one follow of it: one they
   * already have stays as it is. The
   * new routines are made before anything is stored, so a failure leaves the
   * follows where they were for the next check to move again. The periodic
   * check then subscribes at the source.
   */
  const moveReplacedFollows = async (sources: WatchSource[]) => {
    const stored = await readStored();
    const successorOf = (follow: FollowRecord) => {
      if (sources.some((s) => s.source === follow.source)) return undefined;
      const source = sources.find((s) => replacedBy(s).includes(follow.source));
      // Until it reads an account, a source with no target cannot say which one to follow.
      return source && (source.target !== null || source.account) ? source : undefined;
    };
    const moving = stored.follows.filter((follow) => successorOf(follow));
    if (moving.length === 0) return;
    const follows = stored.follows.filter((follow) => !moving.includes(follow));
    const moved: { from: FollowRecord; source: WatchSource; target: string }[] = [];
    for (const old of moving) {
      const source = successorOf(old);
      if (!source) continue;
      const owner = ownerOfFollow(old);
      const account = source.target === null ? (source.account ?? null) : null;
      const target = account ?? old.target;
      const kept = follows.some(
        (f) =>
          f.source === source.source &&
          ownerOfFollow(f) === owner &&
          (source.target === null || f.target === target),
      );
      if (!kept) {
        const optionKeys = new Set(source.options.map((option) => option.key));
        follows.push({
          ...old,
          source: source.source,
          target,
          ...(account ? { account } : {}),
          kinds: old.kinds.filter((kind) => source.kinds.some((k) => k.kind === kind)),
          options: Object.fromEntries(
            Object.entries(old.options).filter(([key]) => optionKeys.has(key)),
          ),
        });
      }
      moved.push({ from: old, source, target });
      log.info("follow moved to the source that replaced its own", {
        from: old.source,
        to: source.source,
        target,
        kept,
      });
    }
    for (const { source, target } of moved) {
      await syncRoutines(
        source,
        { source: source.source, target },
        follows.filter((f) => f.source === source.source && f.target === target),
      );
    }
    await writeStored({ ...stored, follows });
    // The old routines go last: one left behind finds no follow and does nothing.
    for (const { from } of moved) {
      const prefix = `${FOLLOW_KEY_PREFIX}${from.source}:${from.target}:`;
      for (const routine of await deps.routines.listRoutines()) {
        if (!routine.key?.startsWith(prefix)) continue;
        await removeRoutine(routine.id).catch((error: unknown) =>
          log.warn("old follow routine not removed", {
            key: routine.key,
            error: messageOf(error),
          }),
        );
      }
    }
  };

  /**
   * Ends the follows of each source a provider retired, with their routines,
   * and tells each owner once per chat they reported to. A source only
   * missing from the list is never retired: a provider that failed to answer
   * lists none. One a provider lists again is followed as before.
   */
  const retireFollows = async (read: SourcesRead) => {
    const retiredOf = (follow: FollowRecord) =>
      read.watch.some((s) => s.source === follow.source)
        ? undefined
        : read.retired.find((r) => r.source === follow.source);
    const stored = await readStored();
    const ending = stored.follows.filter((follow) => retiredOf(follow));
    if (ending.length === 0) return;
    // Retiring a source ends collection, not the delivery permissions of its queued items.
    const retiredDelivery = (await deps.settings.get("conciergeRetiredDelivery")) as {
      follows?: FollowRecord[];
    } | null;
    const retained = (retiredDelivery?.follows ?? []).filter(
      (old) =>
        !ending.some(
          (follow) =>
            old.source === follow.source &&
            old.target === follow.target &&
            ownerOfFollow(old) === ownerOfFollow(follow),
        ),
    );
    await deps.settings.set("conciergeRetiredDelivery", { follows: [...retained, ...ending] });
    // Stored first: a routine left behind finds no follow and does nothing.
    await writeStored({ ...stored, follows: stored.follows.filter((f) => !ending.includes(f)) });
    for (const follow of ending) {
      const prefix = `${FOLLOW_KEY_PREFIX}${follow.source}:${follow.target}:`;
      for (const routine of await deps.routines.listRoutines()) {
        if (!routine.key?.startsWith(prefix)) continue;
        await removeRoutine(routine.id).catch((error: unknown) =>
          log.warn("retired follow routine not removed", {
            key: routine.key,
            error: messageOf(error),
          }),
        );
      }
    }
    await syncDigest();
    // One notice per owner and chat the follows reported to.
    const notices = new Map<
      string,
      { owner: ConciergeOwner; chat: string | null; ended: string[]; sources: Set<string> }
    >();
    for (const follow of ending) {
      const owner = ownerOfFollow(follow);
      const key = `${owner}\u0000${follow.chat ?? ""}`;
      const notice = notices.get(key) ?? {
        owner,
        chat: follow.chat,
        ended: [],
        sources: new Set(),
      };
      const label = retiredOf(follow)?.label ?? follow.source;
      // A source that follows the connected account names no target of its own.
      notice.ended.push(
        follow.target && follow.target !== follow.account ? `${label} ${follow.target}` : label,
      );
      notice.sources.add(follow.source);
      notices.set(key, notice);
    }
    const language = await service.language().catch(() => null);
    for (const notice of notices.values()) {
      const chatId = await service.deliveryChat(notice.chat, notice.owner).catch(() => null);
      if (!chatId) continue;
      await service
        .sayAsRome(chatId, {
          type: "text",
          content: retiredNotice([...new Set(notice.ended)], notice.sources, language),
        })
        .catch((error: unknown) =>
          log.warn("retired follows notice not written", { chatId, error: messageOf(error) }),
        );
    }
    log.info("retired follows ended", { follows: ending.length, notices: notices.size });
  };

  const toDto = (
    source: WatchSource,
    follow: FollowRecord,
    chat: ConciergeChatRef,
  ): ConciergeFollowDto => {
    const options: Record<string, string | boolean | string[]> = {};
    for (const option of source.options) {
      options[option.key] = optionValue(option, follow.options[option.key]);
    }
    const kinds = source.kinds.map((k) => ({ kind: k.kind, on: follow.kinds.includes(k.kind) }));
    // A kind on whose subscription at the source is missing gets no events, whatever the source's status.
    const undelivered = source.kinds.filter(
      (k) => follow.kinds.includes(k.kind) && source.undelivered?.kinds.includes(k.kind),
    );
    const ready = source.status === "ready" && undelivered.length === 0;
    return {
      target: follow.target,
      state: !ready ? "unavailable" : kinds.some((k) => k.on) ? "active" : "off",
      ...(source.status === "ready" && undelivered.length > 0 && source.undelivered
        ? {
            reason: `${undelivered.map((k) => k.label).join(", ")}: ${source.undelivered.reason}`,
          }
        : {}),
      kinds,
      options,
      preference: follow.preference,
      delivery: deliveryOf(follow),
      chat,
    };
  };

  /** The source as it is once these kinds were just subscribed: none of them is undelivered. */
  const withArmed = (source: WatchSource, kinds: string[]): WatchSource =>
    source.undelivered
      ? {
          ...source,
          undelivered: {
            ...source.undelivered,
            kinds: source.undelivered.kinds.filter((k) => !kinds.includes(k)),
          },
        }
      : source;

  /**
   * Marks these kinds of a source subscribed in the sources read last, and
   * tells the task lists if a follow now shows delivered.
   */
  const armCached = (source: WatchSource, kinds: string[]) => {
    if (!sourcesCache || kinds.length === 0) return;
    const previous = sourcesCache;
    sourcesCache = {
      ...previous,
      watch: previous.watch.map((s) => (s.source === source.source ? withArmed(s, kinds) : s)),
    };
    void tellIfFollowsChanged(previous, sourcesCache).catch((error: unknown) =>
      log.warn("follow change check failed", { error: messageOf(error) }),
    );
  };

  /** Applies a change to a follow record, checked against its source. */
  const applyChange = (
    source: WatchSource,
    follow: FollowRecord,
    change: ConciergeFollowChange,
  ): FollowRecord => {
    const next: FollowRecord = {
      ...follow,
      kinds: [...follow.kinds],
      options: { ...follow.options },
    };
    if (change.options) Object.assign(next.options, validateOptions(source, change.options));
    // An option that a kind requires turns the kind on with it, unless the change says otherwise.
    for (const kind of source.kinds) {
      const requires = kind.requires;
      if (!requires || change.options?.[requires.option] !== requires.value) continue;
      if (change.kinds?.[kind.kind] === undefined && !next.kinds.includes(kind.kind)) {
        next.kinds.push(kind.kind);
      }
    }
    if (change.kinds) {
      for (const [kind, on] of Object.entries(change.kinds)) {
        if (!source.kinds.some((k) => k.kind === kind)) {
          const kinds = source.kinds.map((k) => k.kind).join(", ");
          throw new Error(`${source.source} has no kind "${kind}". Its kinds: ${kinds}.`);
        }
        if (typeof on !== "boolean") throw new Error(`kinds.${kind} must be true or false`);
        next.kinds = on
          ? [...new Set([...next.kinds, kind])]
          : next.kinds.filter((k) => k !== kind);
      }
    }
    if (change.preference !== undefined) {
      const preference = change.preference?.trim() ?? "";
      if (preference.length > CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH) {
        throw new Error(
          `preference must be at most ${CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH} characters`,
        );
      }
      next.preference = preference || null;
    }
    if (change.delivery !== undefined) {
      const delivery = { ...deliveryOf(follow), ...validateDelivery(change.delivery) };
      if (!delivery.now && !delivery.digest) {
        throw new Error(
          "delivery needs now or digest on: with both off nothing is told. To stop following, unfollow it.",
        );
      }
      next.delivery = delivery;
    }
    // A kind that needs an option value the follow does not have is off.
    next.kinds = next.kinds.filter((kind) => {
      const requires = source.kinds.find((k) => k.kind === kind)?.requires;
      if (!requires) return true;
      const option = source.options.find((o) => o.key === requires.option);
      return option ? optionValue(option, next.options[requires.option]) === requires.value : false;
    });
    return next;
  };

  const ensure = async (provider: WatchProvider, follow: FollowRecord, dryRun: boolean) => {
    if (follow.kinds.length === 0) return;
    const outcome = await run(provider, "ensure", {
      source: follow.source,
      target: follow.target,
      kinds: follow.kinds,
      dryRun,
    });
    if (outcome.status !== "ok") throw new Error(failure(provider.actions.ensure, outcome));
  };

  // Every change reads the whole setting and writes it back, so two at once
  // (two execute_action calls, chat and the API) would lose one. They take turns.
  let writes: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const next = writes.then(task);
    writes = next.catch(() => undefined);
    return next;
  };

  /** The other owners' follows of one target, which share its routines. */
  const othersOn = (
    stored: StoredFollowing,
    source: string,
    target: string,
    owner: ConciergeOwner,
  ) =>
    stored.follows.filter(
      (f) => f.source === source && f.target === target && ownerOfFollow(f) !== owner,
    );

  /** An owner's follow of one target, or undefined. */
  const findFollow = (
    stored: StoredFollowing,
    owner: ConciergeOwner,
    matches: (follow: FollowRecord) => boolean,
  ) => followsOf(stored, owner).find(matches);

  const unserialized: ConciergeFollowing = {
    async list(owner = GUARDIAN_OWNER) {
      const [{ services, watch }, stored, connections] = await Promise.all([
        readProviders(true),
        readStored(),
        deps.connections(),
      ]);
      const mine = followsOf(stored, owner);
      const chats = new Map<string, ConciergeChatRef>();
      for (const follow of mine) {
        const key = follow.chat ?? "";
        if (!chats.has(key)) chats.set(key, await chatRefOf(follow.chat, owner));
      }
      return {
        connectors: mergeConnectors({
          connections,
          services,
          watch: watch.map(({ provider: _provider, source: _source, ...section }) => ({
            ...section,
            kinds: section.kinds.map(({ triggers: _triggers, ...kind }) => kind),
          })),
          followsOf: (service) => {
            const source = watch.find((s) => s.source === service);
            return source
              ? mine
                  .filter((f) => f.source === service)
                  .map((f) => toDto(source, f, chats.get(f.chat ?? "") as ConciergeChatRef))
              : [];
          },
        }),
        rules: rulesOf(stored, owner),
      };
    },

    async follow(change, owner = GUARDIAN_OWNER) {
      const source = await sourceOf(change.source, true);
      if (source.status !== "ready") {
        throw new Error(
          `${source.label} cannot be followed now: ${source.statusReason ?? source.status}`,
        );
      }
      const account = source.account ?? "";
      let target = change.target?.trim() ?? "";
      if (source.target) {
        if (!target) {
          throw new Error(
            `${source.label} needs a target: ${source.target.format}, for example ${source.target.example}.`,
          );
        }
      } else {
        // The connected account itself; naming another one is a mistake to say out loud.
        if (target && target.toLowerCase() !== account.toLowerCase()) {
          throw new Error(
            `${source.label} follows the account connected to Rome, ${account}, not ${target}. Leave target out.`,
          );
        }
        target = account;
      }
      const stored = await readStored();
      const existing = findFollow(
        stored,
        owner,
        (f) => f.source === source.source && f.target === target,
      );
      const base: FollowRecord = existing ?? {
        source: source.source,
        target,
        account,
        kinds: source.kinds.filter((k) => k.default).map((k) => k.kind),
        options: {},
        preference: null,
        chat: await chatForNewFollow(change.chatId, owner),
        owner,
        createdAt: Date.now(),
      };
      const next = keepMovedFrom(base, {
        ...applyChange(source, base, change),
        account,
        owner,
        // One that exists moves only when the change names a chat.
        ...(existing && change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
      });
      // Check first, so a refusal (no admin rights for a webhook) leaves nothing behind.
      await ensure(source.provider, next, true);
      await ensure(source.provider, next, false);
      armCached(source, next.kinds);
      await syncRoutines(source, next, [...othersOn(stored, source.source, target, owner), next]);
      await writeStored({
        ...stored,
        follows: [...stored.follows.filter((f) => f !== existing), next],
      });
      // Whether this person gets a digest follows whether any follow asks for one.
      if (!existing || change.delivery) await syncDigest();
      return toDto(withArmed(source, next.kinds), next, await chatRefOf(next.chat, owner));
    },

    async configure(change, owner = GUARDIAN_OWNER) {
      const source = await sourceOf(change.source);
      const stored = await readStored();
      const target = change.target?.trim() || (source.target ? "" : (source.account ?? ""));
      const existing = findFollow(
        stored,
        owner,
        (f) => f.source === source.source && f.target === target,
      );
      if (!existing) return null;
      const next = keepMovedFrom(existing, {
        ...applyChange(source, existing, change),
        owner,
        ...(change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
      });
      const added = next.kinds.filter((k) => !existing.kinds.includes(k));
      if (added.length > 0 && source.status === "ready") {
        await ensure(source.provider, { ...next, kinds: added }, false);
        armCached(source, added);
      }
      await syncRoutines(source, next, [...othersOn(stored, source.source, target, owner), next]);
      await writeStored({
        ...stored,
        follows: stored.follows.map((f) => (f === existing ? next : f)),
      });
      if (change.delivery) await syncDigest();
      return toDto(
        withArmed(source, source.status === "ready" ? added : []),
        next,
        await chatRefOf(next.chat, owner),
      );
    },

    async unfollow(sourceName, rawTarget, owner = GUARDIAN_OWNER) {
      const stored = await readStored();
      const target = rawTarget.trim();
      const existing = findFollow(
        stored,
        owner,
        (f) =>
          f.source === sourceName && (f.target === target || (!target && f.target === f.account)),
      );
      const followed = existing?.target ?? target;
      let revokedRetired = false;
      const retiredDelivery = (await deps.settings.get("conciergeRetiredDelivery")) as {
        follows?: FollowRecord[];
      } | null;
      if (
        retiredDelivery?.follows?.some(
          (follow) =>
            follow.source === sourceName &&
            ownerOfFollow(follow) === owner &&
            (!target || follow.target === target),
        )
      ) {
        revokedRetired = true;
        await deps.settings.set("conciergeRetiredDelivery", {
          follows: retiredDelivery.follows.filter(
            (follow) =>
              !(
                follow.source === sourceName &&
                ownerOfFollow(follow) === owner &&
                (!target || follow.target === target)
              ),
          ),
        });
      }
      // Another person's follow of the same target keeps the routines it needs.
      const others = othersOn(stored, sourceName, followed, owner);
      let removed = revokedRetired;
      if (others.length > 0) {
        const source = (await readSources().catch(() => [])).find((s) => s.source === sourceName);
        if (source) await syncRoutines(source, { source: sourceName, target: followed }, others);
      } else {
        const prefix = `${FOLLOW_KEY_PREFIX}${sourceName}:${followed}:`;
        for (const routine of await deps.routines.listRoutines()) {
          if (!routine.key?.startsWith(prefix)) continue;
          await removeRoutine(routine.id);
          removed = true;
        }
      }
      if (existing) {
        await writeStored({ ...stored, follows: stored.follows.filter((f) => f !== existing) });
        removed = true;
        await syncDigest();
        // Nothing is released yet; the connector answers so (rome-os/rome#1658).
        const provider = (await readSources().catch(() => [])).find(
          (s) => s.source === existing.source,
        )?.provider;
        if (provider && others.length === 0) {
          await run(provider, "release", {
            source: existing.source,
            target: existing.target,
            consumer: CONSUMER,
          }).catch(() => undefined);
        }
      }
      return { removed };
    },

    rules: async (owner = GUARDIAN_OWNER) => rulesOf(await readStored(), owner),

    async sourceStatus(name) {
      const source = (await readSources(true)).find((s) => s.source === name);
      if (!source) return "none";
      if (source.status !== "ready") return "waiting";
      // Ready once a follow could subscribe there now: the check a follow
      // runs first, such as whether the mailbox's notifications can start.
      // A source that needs a target cannot be asked without one.
      if (source.target !== null) return "ready";
      const outcome = await run(source.provider, "ensure", {
        source: source.source,
        target: source.account ?? "",
        kinds: source.kinds.filter((k) => k.default).map((k) => k.kind),
        dryRun: true,
      }).catch((error: unknown) => ({ status: "error", error: messageOf(error) }));
      return outcome.status === "ok" ? "ready" : "waiting";
    },

    async isFollowing(source, owner) {
      return followsOf(await readStored(), owner).some((f) => f.source === source);
    },

    quietUntil,

    async setRules(change, owner = GUARDIAN_OWNER) {
      if (
        change.digestTimes &&
        managedBriefOwners(await deps.settings.get(BRIEF_SETTINGS_KEY)).installed
      )
        throw new Error(
          "Change brief times with brief_configure; a custom legacy schedule must be changed through its actual routines.",
        );
      const stored = await readStored();
      const next = parseFollowRules({ ...rulesOf(stored, owner), ...change });
      await writeStored(
        owner === GUARDIAN_OWNER
          ? { ...stored, ...next }
          : {
              ...stored,
              people: { ...stored.people, [owner]: { ...stored.people?.[owner], ...next } },
            },
      );
      if (change.digestTimes) await syncDigest();
      // A quiet window that ended or went away frees what it held.
      if (change.quietHours !== undefined) void outsideAction(() => delivery.deliver());
      return next;
    },

    timezone: (owner) => timezoneOf(owner),
    async setTimezone(owner, timezone) {
      if (owner === GUARDIAN_OWNER) return;
      const stored = await readStored();
      if (stored.people?.[owner]?.timezone === timezone) return;
      await writeStored({
        ...stored,
        people: { ...stored.people, [owner]: { ...stored.people?.[owner], timezone } },
      });
      // A visitor's digest, and their scheduled tasks, run at their own local times.
      await syncDigest();
      await deps.timezoneMoved?.(owner, timezone);
    },

    // Read outside the write queue: the labels may ask the providers, and a
    // slow one must not hold up an archive, unarchive or delete behind it.
    async followsOfChat(chatId, owner) {
      const follows = followsOf(await readStored(), owner).filter((f) => f.chat === chatId);
      if (follows.length === 0) return [];
      // A source that cannot be read now is named by its id.
      const sources = await readSources().catch(() => [] as WatchSource[]);
      return follows.map(({ source, target }) => ({
        source,
        label: sources.find((s) => s.source === source)?.label ?? source,
        target,
      }));
    },

    async moveToMainChat(chatId, to = null, archived = false) {
      const stored = await readStored();
      const moved = stored.follows.filter((f) => f.chat === chatId).length;
      if (moved > 0) {
        await writeStored({
          ...stored,
          follows: stored.follows.map((f) =>
            f.chat === chatId ? { ...f, chat: to, ...(archived ? { movedFrom: chatId } : {}) } : f,
          ),
        });
      }
      await deps.items.moveToMainChat(chatId, to);
      return moved;
    },

    async followsMovedFrom(chatId, mainChat, owner) {
      const follows = followsOf(await readStored(), owner).filter(
        (f) => f.movedFrom === chatId && f.chat === mainChat,
      );
      if (follows.length === 0) return [];
      const sources = await readSources().catch(() => [] as WatchSource[]);
      return follows.map(({ source, target }) => ({
        source,
        label: sources.find((s) => s.source === source)?.label ?? source,
        target,
      }));
    },

    async restoreToChat(chatId, mainChat, owner, moveBack) {
      const stored = await readStored();
      const marked = (f: FollowRecord) => f.movedFrom === chatId && ownerOfFollow(f) === owner;
      if (!stored.follows.some(marked)) return 0;
      let moved = 0;
      await writeStored({
        ...stored,
        follows: stored.follows.map((f) => {
          if (!marked(f)) return f;
          const { movedFrom: _, ...unmarked } = f;
          if (!moveBack || f.chat !== mainChat) return unmarked;
          moved += 1;
          return { ...unmarked, chat: chatId };
        }),
      });
      return moved;
    },

    async reconcile() {
      await syncDigest();
      await keepNoPayloads();
      if ((await readStored()).follows.length === 0 && !deps.collectMail) return;
      const read = await readProviders(true);
      const sources = read.watch;
      // Mail owed while a connection was broken is asked for again now.
      if (deps.deliveries) deps.deliveries.retryNow();
      for (const source of sources.filter(mailSource)) {
        if (source.status !== "ready" || !source.account) continue;
        try {
          await exclusive(() => removeMailFollowRoutines(source));
          const outcome = await run(source.provider, "ensure", {
            source: source.source,
            target: source.account,
            kinds: source.kinds.map((k) => k.kind),
            dryRun: false,
          });
          if (outcome.status !== "ok")
            throw new Error(failure(source.provider.actions.ensure, outcome));
        } catch (error) {
          log.warn("mail collection not restored", {
            source: source.source,
            error: messageOf(error),
          });
        }
      }
      await exclusive(() => retireFollows(read)).catch((error: unknown) =>
        log.warn("retired follows not ended", { error: messageOf(error) }),
      );
      // A failed move leaves the follows where they were; the rest still runs.
      await exclusive(() => moveReplacedFollows(sources)).catch((error: unknown) =>
        log.warn("follows not moved to the source that replaced theirs", {
          error: messageOf(error),
        }),
      );
      const { follows } = await readStored();
      for (const follow of follows) {
        const source = sources.find((s) => s.source === follow.source);
        if (source?.status !== "ready") continue;
        await ensure(source.provider, follow, false).then(
          () => armCached(source, follow.kinds),
          (error: unknown) =>
            log.warn("follow subscription not restored", {
              source: follow.source,
              target: follow.target,
              error: messageOf(error),
            }),
        );
      }
    },
  };
  const following: ConciergeFollowing = {
    ...unserialized,
    connectedServices() {
      // Every turn's header reads this, so it asks the providers again far
      // less often than a read of the sources does: the paths where a
      // service gets connected read them fresh themselves.
      refreshSourcesIfStale(HEADER_SOURCES_TTL_MS);
      return lastGoodServices ? lastGoodServices.filter((service) => service.state !== null) : null;
    },

    async followsIn(chatId, owner) {
      // The panel answers at once from the sources read last: asking the
      // providers costs a round trip to each service. When that read is
      // stale it starts another, and tells the list if a follow shows otherwise.
      const stored = await readStored();
      // The digest times come from the owner's digest routines that still run,
      // never from the rules: the daily brief replaced the digest and removed
      // those routines, except for an owner who kept an older digest schedule.
      const keyPrefix =
        owner === GUARDIAN_OWNER
          ? DIGEST_KEY_PREFIX
          : `${DIGEST_KEY_PREFIX}${mainChatIdOf(owner)}:`;
      const ownKey = (key: string) =>
        key.startsWith(keyPrefix) && /^\d\d:\d\d$/.test(key.slice(keyPrefix.length));
      const digestTimes = new Set<string>();
      let nextAt: number | null = null;
      for (const routine of await deps.routines.listRoutines()) {
        if (!routine.enabled || !routine.key || !ownKey(routine.key)) continue;
        const { trigger } = routine;
        // Apps call these times daily, so a schedule that is not daily names
        // neither a time nor a next digest.
        if (trigger.type !== "schedule" || trigger.date || !isPlainDaily(trigger.rrule)) continue;
        digestTimes.add(trigger.localTime);
        const at = routine.nextRunAt?.getTime();
        if (at !== undefined && (nextAt === null || at < nextAt)) nextAt = at;
      }
      const items: TaskListFollowItem[] = [];
      for (const follow of followsOf(stored, owner)) {
        if ((await chatRefOf(follow.chat, owner)).id !== chatId) continue;
        const { label, state } = followShownWith(sourcesCache, follow);
        items.push({
          kind: "follow",
          source: follow.source,
          label,
          target: follow.target,
          state,
          digestTimes: [...digestTimes].sort(),
          nextAt,
          ...(follow.createdAt !== undefined ? { createdAt: follow.createdAt } : {}),
        });
      }
      // A chat with no follows shows nothing the sources decide.
      if (items.length > 0) refreshSourcesIfStale();
      return items;
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
    follow: (change, owner) => exclusive(() => unserialized.follow(change, owner)),
    configure: (change, owner) => exclusive(() => unserialized.configure(change, owner)),
    unfollow: (source, target, owner) =>
      exclusive(() => unserialized.unfollow(source, target, owner)),
    setRules: (change, owner) => exclusive(() => unserialized.setRules(change, owner)),
    setTimezone: (owner, timezone) => exclusive(() => unserialized.setTimezone(owner, timezone)),
    moveToMainChat: (chatId, to, archived) =>
      exclusive(() => unserialized.moveToMainChat(chatId, to, archived)),
    restoreToChat: (chatId, mainChat, owner, moveBack) =>
      exclusive(() => unserialized.restoreToChat(chatId, mainChat, owner, moveBack)),
  };
  service.attachFollowing(following);

  /** Stores a normalized event for one follow's owner. It waits in the inbox for triage. */
  const queueForFollow = (
    follow: FollowRecord,
    raw: NormalizedEvent,
    recordKey?: string,
  ): Record<string, string> => {
    const event: FollowEvent = {
      id: String(raw.id),
      ...(recordKey ? { recordKey } : {}),
      source: follow.source,
      kind: String(raw.kind),
      target: follow.target,
      account: follow.account,
      ...(typeof raw.actor === "string" ? { actor: raw.actor } : {}),
      ...(typeof raw.subject === "string" ? { subject: raw.subject } : {}),
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(typeof raw.excerpt === "string" ? { excerpt: raw.excerpt } : {}),
      byYou: raw.byYou === true,
      addressedTo: addressedToOf(raw.addressedTo),
      labels: cleanLabels(raw.labels),
      at: now(),
      owner: ownerOfFollow(follow),
    };
    const owner = ownerOfFollow(follow);
    // Before the event is looked up, so one forgotten by now counts as new.
    deps.items.forgetTriaged(new Date(event.at - KEEP_DELIVERED_MS));
    const queued = deps.items.receive(owner, event.id, { ...event }, new Date(event.at));
    outsideAction(() => batcher.arm());
    return queued ? { queued: event.kind } : { ignored: "already received" };
  };

  /** The mailbox a mail event names, in lower case. */
  const mailboxOf = (event: Event) =>
    typeof event.data.emailAddress === "string" ? event.data.emailAddress.toLowerCase() : "";
  /** A mailbox that must be connected or reconnected, in the words core's mail reads use. */
  const NEEDS_CONNECTION = /\b[a-z_]+_(not_connected|connection_broken):/;

  /**
   * Collects one mail: the connection normalizes it, its metadata is stored,
   * then each follow of the mailbox gets it. Taken only once stored; a failure
   * throws, and the event is delivered again later.
   */
  const collectMailEvent = async (event: Event): Promise<DeliveryAnswer> => {
    const readsIt = (s: WatchSource) =>
      mailSource(s) && s.kinds.some((k) => k.triggers.some((t) => t.eventName === event.topic));
    const read = async (fresh: boolean) => (await readProviders(fresh, true)).watch.find(readsIt);
    const source = (await read(false)) ?? (await read(true));
    // Also when the provider did not answer: the event waits for it.
    if (!source) throw new Error(`No mail source reads ${event.topic} now`);
    // Not connected: the mail waits without reading anything, and a
    // connection change asks again (reconcile's kick).
    if (source.status === "not_connected") return "not_yet";
    const account = source.account ?? mailboxOf(event);
    if (!account) return source.status === "ready" ? "rejected" : "not_yet";
    // A read that fails throws out of the connection's action, or answers an error.
    const outcome = await run(
      source.provider,
      "normalize",
      {
        source: source.source,
        eventName: event.topic,
        payload: event.data,
        account,
        kinds: source.kinds.map((k) => k.kind),
      },
      // Delivered outside any action, one message per topic at a time, so it may wait for a worker.
      { omitFromRecord: ["payload"], whenWorkersBusy: "queue" },
    ).catch((error: unknown): ActionOutcome => ({ status: "error", error: messageOf(error) }));
    if (outcome.status !== "ok") {
      const error = failure(source.provider.actions.normalize, outcome);
      // The mailbox's mail waits until it is connected again, without counting a failure.
      if (NEEDS_CONNECTION.test(error)) {
        log.info("mail waits for its connection", { source: source.source });
        return "not_yet";
      }
      throw new Error(error);
    }
    const normalized = outcome.data as
      | { keep: false; reason: string }
      | { keep: true; event: NormalizedEvent }
      | undefined;
    if (!normalized?.keep) {
      log.info("mail not collected", {
        source: source.source,
        reason: normalized?.reason ?? "dropped",
      });
      return "rejected";
    }
    const recordKey = deps.collectMail!(
      source.source,
      account,
      normalized.event,
      event.publishedAt,
    );
    if (recordKey === null) {
      log.info("mail of an earlier connection not collected", { source: source.source });
      return "rejected";
    }
    const kind = String(normalized.event.kind);
    // Each person who follows the mailbox hears it once, through their own follow.
    for (const follow of (await readStored()).follows) {
      if (follow.source !== source.source) continue;
      if (follow.target.toLowerCase() !== account.toLowerCase()) continue;
      if (!follow.kinds.includes(kind)) continue;
      queueForFollow(follow, normalized.event, recordKey);
    }
    return "taken";
  };
  if (deps.deliveries && deps.collectMail) {
    deps.deliveries.register(collectMailEvent);
  }

  deps.actions.register({
    config: followingActionConfig(
      CONCIERGE_FOLLOW_ACTION,
      "Internal: hands an event from something the Concierge follows to its queue. Fired by its follow routines; not agent-callable.",
      "write",
    ),
    execute: async (args) => {
      const payload = args.__triggerPayload;
      const { source, target, eventName } = args as Record<string, unknown>;
      if (
        typeof source !== "string" ||
        typeof target !== "string" ||
        typeof eventName !== "string" ||
        !payload ||
        typeof payload !== "object"
      ) {
        return {
          status: "error",
          error: "concierge_follow_event needs source, target, eventName and an event payload",
        };
      }
      // Each person who follows the target hears it once, through their own follow.
      const follows = (await readStored()).follows.filter(
        (f) => f.source === source && f.target === target,
      );
      if (follows.length === 0) return { status: "ok", data: { ignored: "not followed" } };
      const watchedSource = (await readSources()).find((s) => s.source === source);
      const provider = watchedSource?.provider;
      if (!provider) return { status: "ok", data: { ignored: "no provider watches it now" } };
      // A follow routine of a mailbox made before mail was collected: core:mail hands its mail on.
      if (mailSource(watchedSource)) {
        return { status: "ok", data: { ignored: "mail reaches its follows when collected" } };
      }
      const results: Record<string, string>[] = [];
      for (const follow of follows) {
        // The event itself (a whole mail, say) stays out of the execution record.
        const outcome = await run(
          provider,
          "normalize",
          { source, eventName, payload, account: follow.account, kinds: follow.kinds },
          { omitFromRecord: ["payload"] },
        );
        if (outcome.status !== "ok") {
          return { status: "error", error: failure(provider.actions.normalize, outcome) };
        }
        const normalized = outcome.data as
          | { keep: false; reason: string }
          | { keep: true; event: NormalizedEvent }
          | undefined;
        if (!normalized?.keep) {
          results.push({ ignored: normalized?.reason ?? "dropped" });
          continue;
        }
        results.push(queueForFollow(follow, normalized.event));
      }
      return { status: "ok", data: results.length === 1 ? results[0] : { results } };
    },
  });
  deps.actions.register({
    config: followingActionConfig(
      CONCIERGE_DIGEST_ACTION,
      "Internal: hands the owed digest of followed events to the Concierge. Fired by its digest routines; not agent-callable.",
      "write",
    ),
    execute: async (args) => {
      try {
        const owner = typeof args.owner === "string" ? args.owner : GUARDIAN_OWNER;
        const data = await deliverDigest(owner);
        // A person who follows nothing needs no digest once nothing is owed.
        if (!(await readStored()).follows.some((f) => ownerOfFollow(f) === owner)) {
          void syncDigest();
        }
        return { status: "ok", data };
      } catch (error) {
        return errorOf(error);
      }
    },
  });
  registerFollowingActions(deps.actions, following, callingChat, callingOwner);

  // Another app may remove a subscription it shares with these routines (a
  // repo's webhook), which stops them without a word. Subscribing again
  // restores it.
  const runReconcile = () =>
    void following
      .reconcile()
      .catch((error: unknown) => log.warn("follow reconcile failed", { error: messageOf(error) }));
  deps.onCollectorReady?.(runReconcile);
  const firstReconcile = withoutSessionActor(() => setTimeout(runReconcile, RECONCILE_DELAY_MS));
  const reconcileTimer = withoutSessionActor(() =>
    setInterval(runReconcile, RECONCILE_INTERVAL_MS),
  );
  firstReconcile.unref?.();
  reconcileTimer.unref?.();
  // Events and important items owed from before a restart.
  batcher.resumeIn(BOOT_DELIVERY_DELAY_MS);
  delivery.deliverIn(BOOT_DELIVERY_DELAY_MS);

  return () => {
    stopped = true;
    clearTimeout(firstReconcile);
    clearInterval(reconcileTimer);
    batcher.stop();
    delivery.stop();
  };
}

function followingActionConfig(
  name: string,
  description: string,
  sideEffects: "read-only" | "write",
) {
  return {
    name,
    type: "system" as const,
    description,
    // Explicit: only an agent whose allow-list names it may call it.
    visibility: "explicit" as const,
    complexity: "simple" as const,
    speed: "fast" as const,
    reliability: "high" as const,
    sideEffects,
  };
}

const errorOf = (error: unknown) => ({ status: "error" as const, error: messageOf(error) });

/** Reads a follow change from action args, with the same names the list uses. */
export function changeOf(args: Record<string, unknown>): ConciergeFollowChange {
  const record = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const kinds = record(args.kinds);
  const options = record(args.options);
  const delivery = record(args.delivery);
  return {
    source: typeof args.source === "string" ? args.source.trim() : "",
    ...(typeof args.target === "string" && args.target.trim()
      ? { target: args.target.trim() }
      : {}),
    ...(kinds ? { kinds: kinds as Record<string, boolean> } : {}),
    ...(options ? { options } : {}),
    ...(delivery ? { delivery: delivery as Partial<ConciergeFollowDelivery> } : {}),
    ...(args.preference === null || typeof args.preference === "string"
      ? { preference: args.preference as string | null }
      : {}),
    ...(typeof args.chatId === "string" && args.chatId.trim()
      ? { chatId: args.chatId.trim() }
      : {}),
  };
}

const CHANGE_SCHEMA_PROPERTIES = {
  source: {
    type: "string",
    description: `A service as ${CONCIERGE_FOLLOWING_ACTIONS.list} names it.`,
  },
  target: {
    type: "string",
    description:
      "What to follow, in the source's target format. Leave it out for a source with no target.",
  },
  kinds: {
    type: "object",
    description: "Kinds to turn on (true) or off (false), by the names the list gives.",
    additionalProperties: { type: "boolean" },
  },
  options: { type: "object", description: "Option values by the keys the list gives." },
  preference: {
    type: ["string", "null"],
    description: "The guardian's own words on what matters for this follow. Null clears it.",
  },
  delivery: {
    type: "object",
    description:
      "Where its items go: now (an important one is told at once) and digest (every one kept goes into the digest). A switch left out keeps its value; both off is refused.",
    properties: { now: { type: "boolean" }, digest: { type: "boolean" } },
    additionalProperties: false,
  },
  chatId: {
    type: "string",
    description:
      "The Concierge chat its alerts go to, by the id <concierge_chat> or the following list gives. Left out, a new follow reports to the chat you are in, and one that exists keeps its chat.",
  },
} as const;

/**
 * The four follow operations as actions. They run in main (the coordination
 * list in apps/actions/engine.ts); every call to the connector goes through
 * `run`, outside the action's own async context.
 */
function registerFollowingActions(
  actions: { register(action: Action): void },
  following: ConciergeFollowing,
  callingChat: () => string | null,
  callingOwner: () => Promise<ConciergeOwner>,
): void {
  actions.register({
    config: followingActionConfig(
      CONCIERGE_FOLLOWING_ACTIONS.list,
      "Everything about what the Concierge follows for the guardian, in one structure: every service (connected or not, with what is missing), its account, what is followed there with its current settings, and the rules. Pass service for that service's watch catalog too: its target format, kinds and options, which a follow card is built from.",
      "read-only",
    ),
    inputSchema: {
      type: "object",
      properties: {
        service: {
          type: "string",
          description: "One service, as the list names it, with its watch catalog.",
        },
      },
    },
    execute: async (args) => {
      try {
        const service = typeof args.service === "string" && args.service ? args.service : undefined;
        return {
          status: "ok",
          data: agentViewOf(await following.list(await callingOwner()), service),
        };
      } catch (error) {
        return errorOf(error);
      }
    },
  });
  actions.register({
    config: followingActionConfig(
      CONCIERGE_FOLLOWING_ACTIONS.follow,
      "Follow something for the guardian at a source, or change a follow that exists. Kinds and options take the names the following list gives; what is left out keeps its default. Following the same target again is harmless.",
      "write",
    ),
    inputSchema: {
      type: "object",
      required: ["source"],
      properties: CHANGE_SCHEMA_PROPERTIES,
    },
    execute: async (args) => {
      try {
        const change = changeOf(args);
        const owner = await callingOwner();
        const follow = await following.follow(change, owner);
        // Followed again from another chat: it keeps reporting where it did, and the agent asks.
        const here = callingChat() ?? mainChatIdOf(owner);
        const elsewhere = !change.chatId && follow.chat.id !== here;
        return {
          status: "ok",
          data: elsewhere
            ? {
                ...follow,
                note: `Its alerts go to the Concierge chat "${follow.chat.name}", not this one. Ask the guardian whether to move them here; ${CONCIERGE_FOLLOWING_ACTIONS.configure} with chatId "${here}" moves them.`,
              }
            : follow,
        };
      } catch (error) {
        return errorOf(error);
      }
    },
  });
  actions.register({
    config: followingActionConfig(
      CONCIERGE_FOLLOWING_ACTIONS.unfollow,
      `Stop following something for the guardian. Take source and target from ${CONCIERGE_FOLLOWING_ACTIONS.list}.`,
      "write",
    ),
    inputSchema: {
      type: "object",
      required: ["source"],
      properties: {
        source: CHANGE_SCHEMA_PROPERTIES.source,
        target: CHANGE_SCHEMA_PROPERTIES.target,
      },
    },
    execute: async (args) => {
      try {
        const { source, target } = changeOf(args);
        const result = await following.unfollow(source, target ?? "", await callingOwner());
        return result.removed
          ? { status: "ok", data: result }
          : { status: "error", error: `Nothing is followed at ${source} ${target ?? ""}`.trim() };
      } catch (error) {
        return errorOf(error);
      }
    },
  });
  actions.register({
    config: followingActionConfig(
      CONCIERGE_FOLLOWING_ACTIONS.configure,
      "Change what the Concierge follows when the guardian asks. With source (and target), change that follow's kinds, options, preference or delivery (now: important items told at once; digest: items in the digest; one stays on), by the names the following list gives, or move its alerts to another Concierge chat with chatId. The rules hold for every source: digestTimes (when the digest comes each day, HH:mm in the guardian's timezone) and quietHours (a daily window in which nothing urgent is told, null for off).",
      "write",
    ),
    inputSchema: {
      type: "object",
      properties: {
        ...CHANGE_SCHEMA_PROPERTIES,
        quietHours: {
          type: ["object", "null"],
          required: ["start", "end"],
          properties: {
            start: { type: "string", description: "HH:mm, 24-hour, e.g. 22:00" },
            end: { type: "string", description: "HH:mm, 24-hour, e.g. 08:00" },
          },
        },
        digestTimes: {
          type: "array",
          items: { type: "string", description: "HH:mm, 24-hour, e.g. 09:00" },
          minItems: 1,
          maxItems: CONCIERGE_FOLLOW_MAX_DIGEST_TIMES,
        },
      },
    },
    execute: async (args) => {
      try {
        const owner = await callingOwner();
        const data: Record<string, unknown> = {};
        const rulesChange = validateRulesChange(args);
        if (Object.keys(rulesChange).length > 0)
          data.rules = await following.setRules(rulesChange, owner);
        const change = changeOf(args);
        if (change.source) {
          const updated = await following.configure(change, owner);
          if (!updated) {
            return {
              status: "error",
              error:
                `Nothing is followed at ${change.source} ${change.target ?? ""}`.trim() +
                ". Follow it first.",
            };
          }
          data.follow = updated;
        }
        if (Object.keys(data).length === 0) {
          return {
            status: "error",
            error: "Name a follow (source and target) to change, or a rule.",
          };
        }
        return { status: "ok", data };
      } catch (error) {
        return errorOf(error);
      }
    },
  });
}
