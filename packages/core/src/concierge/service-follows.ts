// What the Concierge follows at the services: the ones it can be asked to
// follow, the follows with what their providers need, and the routines that
// hear their events. What can be followed belongs to the connections: a watch
// provider answers which services it connects and, for each one it can watch,
// its status, kinds and options, subscribes at the source, and puts each raw
// event in the common shape (watch-sources.ts). Core never names a source.
// Each event goes to Following (following.ts) as an item, which knows none of this.

import {
  CONCIERGE_FOLLOW_MAX_DIGEST_TIMES,
  CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH,
  type ConciergeChatRef,
  type ConciergeConnectorsResponse,
  type ConciergeFollowChange,
  type ConciergeFollowDelivery,
  type ConciergeFollowDto,
  type ConciergeFollowRules,
} from "@rome/api-types/concierge";
import type { TaskListFollowItem } from "@rome/api-types/task-list";
import type { ConnectionView } from "../api/routes/connections.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import type { Action } from "../apps/actions/types.js";
import { type RoutinesRepository, toRoutine } from "../db/repositories/routines.js";
import { createLogger } from "../logger.js";
import type { RoutineEngine } from "../routines/engine.js";
// Digest keys are `concierge-digest:<HH:mm>`; follow keys are
// `concierge-follow:<source>:<target>:<eventName>`.
import { DIGEST_KEY_PREFIX, FOLLOW_KEY_PREFIX } from "../routines/synced-routine-key.js";
import { type ConciergeOwner, GUARDIAN_OWNER, storedChatId } from "../webchat/owner.js";
import { parseQuietHours } from "./alerts.js";
import { agentViewOf, mergeConnectors, type ProviderService } from "./connectors.js";
import type { AddressedTo } from "./event-shape.js";
import { optionValue, renderOptions } from "./follow-options.js";
import { type FollowSetting, parseDigestTimes, type StoredFollowing } from "./follow-settings.js";
import { type Following, type FollowItem, routineControls } from "./following.js";
import { MAIN_CHAT_NAME, mainChatIdOf } from "./main-chat.js";
import type { ConciergeService } from "./service.js";
import {
  failure,
  type SourcesRead,
  type WatchProvider,
  type WatchSource,
  type WatchSources,
  type WatchTrigger,
  withArmed,
} from "./watch-sources.js";

const log = createLogger("concierge-service-follows");

/** The action each follow routine fires. */
export const CONCIERGE_FOLLOW_ACTION = "core:concierge_follow_event";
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
/** Who claims a shared subscription, for the connector's release (rome-os/rome#1658). */
const CONSUMER = "core:concierge";

/** One person's follow of one target, with the setting Following keeps for it. */
interface Follow {
  owner: ConciergeOwner;
  /** Where the setting is among the owner's. */
  key: string;
  source: string;
  target: string;
  setting: FollowSetting;
}

/** The follows that can still get events. */
const followsIn = (stored: StoredFollowing): Follow[] =>
  Object.entries(stored.follows).flatMap(([owner, settings]) =>
    Object.entries(settings).flatMap(([key, setting]) =>
      setting.ended
        ? []
        : [{ owner, key, source: key.split(":", 1)[0]!, target: setting.target ?? "", setting }],
    ),
  );

/** `stored` with these settings put in, or taken out where one is null. */
function withChanges(
  stored: StoredFollowing,
  changes: readonly { owner: ConciergeOwner; key: string; setting: FollowSetting | null }[],
): StoredFollowing {
  const follows = { ...stored.follows };
  for (const { owner, key, setting } of changes) {
    const { [key]: _, ...others } = follows[owner] ?? {};
    follows[owner] = setting ? { ...others, [key]: setting } : others;
  }
  return { ...stored, follows };
}

/** Whether a source is followed at several targets, each with a setting of its own. */
const keyOf = (source: WatchSource, target: string) =>
  source.target === null ? source.source : `${source.source}:${target}`;

/** The kinds a follow has on: a source that keeps none for it has all or none. */
const kindsOn = (source: WatchSource, { off, service }: FollowSetting): string[] =>
  off ? [] : (service?.kinds ?? source.kinds.map((k) => k.kind));

/** `next`, without where an archive moved it from once it reports to another chat than `before`. */
const keepMovedFrom = (before: FollowSetting, next: FollowSetting): FollowSetting => {
  if (next.chat === before.chat || next.movedFrom === undefined) return next;
  const { movedFrom: _, ...moved } = next;
  return moved;
};

export interface ServiceFollowsDeps {
  /** What can be followed, as the watch providers answer it. */
  sources: WatchSources;
  /**
   * Whether a source's events are handed over with `receive`, so its follows
   * listen to no event themselves. Such a source keeps neither kinds nor
   * options for a follow: the person's words say what matters.
   */
  collects?(source: WatchSource): boolean;
  routines: Pick<
    RoutinesRepository,
    "create" | "findByKey" | "findById" | "listRoutines" | "deleteIfNoActiveRuns" | "update"
  >;
  routineEngine: Pick<RoutineEngine, "activate" | "deactivate">;
  actions: { register(action: Action): void };
  /** Rome's connections and placeholders, as `GET /connections` lists them. */
  connections(): Promise<ConnectionView[]>;
  /**
   * The chat whose turn called a follow action, when a turn did. Reads the
   * action's own context unless a test gives it.
   */
  callingChat?: () => string | null;
}

/** What only the wiring reaches of the follows. */
export interface ServiceFollows {
  /** Sends a collected event of `account` to each person who follows it. Safe to repeat. */
  receive(
    source: WatchSource,
    account: string,
    event: Record<string, unknown>,
    recordKey: string,
  ): Promise<void>;
  /** Ends, moves and subscribes the follows as the sources just read say. */
  reconcile(read: SourcesRead): Promise<void>;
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

/** A source core itself sends from, and what its items go by. */
export interface OwnSource extends ConciergeFollowDelivery {
  source: string;
  label: string;
  on: boolean;
  preference: string | null;
  chat: ConciergeChatRef;
}

/**
 * What the Concierge's actions and the connectors route reach. Each call acts
 * for one owner: that person's follows and rules, never another's.
 */
export interface ConciergeFollowing
  extends Pick<
    Following,
    | "rules"
    | "setRules"
    | "timezone"
    | "setTimezone"
    | "quietUntil"
    | "moveToMainChat"
    | "restoreToChat"
  > {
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
  /**
   * Whether `source` can be followed now, read fresh: `ready` once its
   * provider says so and, for a source with no target, its subscription
   * check passes; `waiting` while a provider lists it but it is not ready
   * yet; `none` when no provider lists it.
   */
  sourceStatus(source: string): Promise<"ready" | "waiting" | "none">;
  /** The sources core itself sends from, as `owner` has them. They are the guardian's alone. */
  ownSources(owner: ConciergeOwner): Promise<OwnSource[]>;
  /** Whether `owner` follows anything at `source`. */
  isFollowing(source: string, owner: ConciergeOwner): Promise<boolean>;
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

/** Whether `rrule` fires once a day at its trigger's time: `FREQ=DAILY`, with at most `INTERVAL=1`. */
const isPlainDaily = (rrule: string | undefined): boolean => {
  const fields = (rrule ?? "")
    .toUpperCase()
    .replace(/^RRULE:/, "")
    .split(";")
    .filter((field) => field !== "INTERVAL=1");
  return fields.length === 1 && fields[0] === "FREQ=DAILY";
};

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

const routineKey = (source: string, target: string, eventName: string) =>
  `${FOLLOW_KEY_PREFIX}${source}:${target}:${eventName}`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** An event as its connection put it in the common shape, as an item of `account`. */
const itemOf = (
  event: Record<string, unknown>,
  source: WatchSource,
  account: string,
  target: string,
): FollowItem => {
  const words = (value: unknown) => (typeof value === "string" ? value : undefined);
  const kind = String(event.kind);
  return {
    id: String(event.id),
    kind: source.kinds.find((k) => k.kind === kind)?.label ?? kind,
    title: words(event.subject),
    summary: words(event.excerpt),
    url: words(event.url),
    from: words(event.actor),
    target,
    account,
    addressedTo: event.addressedTo as AddressedTo,
    byYou: event.byYou === true,
    labels: event.labels as string[],
  };
};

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

/** Starts the follows at the services and registers the follow actions. */
export function startServiceFollows(
  service: ConciergeService,
  core: Following,
  deps: ServiceFollowsDeps,
): ServiceFollows {
  const callingChat = deps.callingChat ?? callingChatOfAction;
  const { sources: watchSources } = deps;
  const { run } = watchSources;
  const collected = deps.collects ?? (() => false);
  /** A collected source has no options to set: what they would say goes in the person's words. */
  const offered = (source: WatchSource): WatchSource =>
    collected(source) ? { ...source, options: [] } : source;
  const readSources = watchSources.watched;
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

  const { store, syncDigest } = core;
  const readStored = store.read;
  const writeStored = store.write;

  /** The follows of one owner. */
  const followsOf = (stored: StoredFollowing, owner: ConciergeOwner) =>
    followsIn(stored).filter((follow) => follow.owner === owner);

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

  /**
   * A follow as the task list shows it, from sources read: its source's label,
   * and its state. `unavailable` while its source cannot deliver it, else
   * `off` with no kind on, else `active`. Before the first read, the stored
   * source and only `off` or `active`.
   */
  const followShownWith = (read: SourcesRead | null, follow: Follow) => {
    const own = core.registered.get(follow.source);
    if (own) return { label: own, state: follow.setting.off ? "off" : "active" } as const;
    if (!read) {
      return { label: follow.source, state: follow.setting.off ? "off" : "active" } as const;
    }
    const source = read.watch.find((s) => s.source === follow.source);
    if (!source) return { label: follow.source, state: "unavailable" } as const;
    return {
      label: source.label,
      state: toDto(source, follow.setting, { id: "", name: "", main: false }).state,
    };
  };
  /**
   * Tells the task lists when a new read of the sources changes how a follow
   * shows, so a client never works out from the connector list whether a
   * follow is delivered.
   */
  const tellIfFollowsChanged = async (before: SourcesRead | null, after: SourcesRead) => {
    const follows = await readStored().then(followsIn, () => []);
    const changed = follows.some((follow) => {
      const was = followShownWith(before, follow);
      const is = followShownWith(after, follow);
      return was.label !== is.label || was.state !== is.state;
    });
    if (changed) store.tellChanged();
  };
  watchSources.onRead((before, after) => {
    void tellIfFollowsChanged(before, after).catch((error: unknown) =>
      log.warn("follow change check failed", { error: messageOf(error) }),
    );
  });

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

  const { reactivate, removeRoutine } = routineControls(deps);

  /**
   * Follows of a collected source have no routines: `receive` gets its events.
   * Removes the ones made before it did.
   */
  const removeCollectedRoutines = async (source: WatchSource) => {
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
    target: string,
    follows: readonly Pick<Follow, "setting">[],
  ) => {
    if (collected(source)) {
      await removeCollectedRoutines(source);
      return;
    }
    const listened = new Set(follows.flatMap((f) => kindsOn(source, f.setting)));
    const wanted = new Map<string, WatchTrigger>();
    for (const kind of source.kinds) {
      if (!listened.has(kind.kind)) continue;
      for (const trigger of kind.triggers) {
        const filter = trigger.filter?.map((c) => ({
          field: c.field,
          equals: c.equals.replaceAll("{target}", target),
        }));
        wanted.set(trigger.eventName, {
          eventName: trigger.eventName,
          ...(filter ? { filter } : {}),
        });
      }
    }
    const prefix = `${FOLLOW_KEY_PREFIX}${source.source}:${target}:`;
    for (const routine of await deps.routines.listRoutines()) {
      if (!routine.key?.startsWith(prefix)) continue;
      if (!wanted.has(routine.key.slice(prefix.length))) await removeRoutine(routine.id);
    }
    for (const trigger of wanted.values()) {
      const key = routineKey(source.source, target, trigger.eventName);
      const args = { source: source.source, target, eventName: trigger.eventName };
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
          name: `Follow ${target} (${source.label})`,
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

  /** A follow with these kinds on and these option values, and what they say to triage. */
  const withChoices = (
    source: WatchSource,
    { off: _off, service, ...setting }: FollowSetting,
    kinds: string[],
    options: Record<string, unknown>,
  ): FollowSetting => {
    const state = kinds.length === 0 ? { off: true as const } : {};
    if (collected(source)) return { ...setting, ...state };
    const labels = source.kinds.filter((k) => kinds.includes(k.kind)).map((k) => k.label);
    return {
      ...setting,
      ...state,
      guidance: [`Kinds: ${labels.join(", ")}`, ...renderOptions(source.options, options)],
      service: { account: service?.account ?? source.account ?? "", kinds, options },
    };
  };

  /**
   * Moves the follows of a source that is gone to the source that names it in
   * `replaces`, keeping each follow's chat, owner and preference, and the kinds
   * and options the new source has. A source with no target follows the
   * account it reads now, so its follows wait until it names one, the moved
   * follow takes that account, and an owner keeps one follow of it: one they
   * already have stays as it is. A collected source keeps no options, so the
   * ones chosen go into the person's words. The
   * new routines are made before anything is stored, so a failure leaves the
   * follows where they were for the next check to move again. The periodic
   * check then subscribes at the source.
   */
  const moveReplacedFollows = async (sources: WatchSource[]) => {
    const stored = await readStored();
    const moved: { from: Follow; source: WatchSource; target: string }[] = [];
    let next = stored;
    for (const old of followsIn(stored)) {
      if (core.registered.has(old.source) || sources.some((s) => s.source === old.source)) continue;
      const source = sources.find((s) => replacedBy(s).includes(old.source));
      // Until it reads an account, a source with no target cannot say which one to follow.
      if (!source || (source.target === null && !source.account)) continue;
      const target = source.target === null ? (source.account ?? "") : old.target;
      const { owner, setting } = old;
      const key = keyOf(source, target);
      const taken = next.follows[owner]?.[key];
      const kept = taken !== undefined && !taken.ended;
      const changes = [{ owner, key: old.key, setting: null as FollowSetting | null }];
      if (!kept) {
        const kinds = kindsOn(source, setting).filter((kind) =>
          source.kinds.some((k) => k.kind === kind),
        );
        const options = Object.fromEntries(
          Object.entries(setting.service?.options ?? {}).filter(([name]) =>
            source.options.some((option) => option.key === name),
          ),
        );
        const chosen = source.options.filter(
          (option) =>
            JSON.stringify(optionValue(option, options[option.key])) !==
            JSON.stringify(option.default),
        );
        changes.push({
          owner,
          key,
          setting: withChoices(
            source,
            {
              ...setting,
              target,
              ...(source.target === null && setting.service
                ? { service: { ...setting.service, account: target } }
                : {}),
              ...(collected(source)
                ? {
                    preference:
                      [setting.preference, ...renderOptions(chosen, options)]
                        .filter(Boolean)
                        .join("\n") || null,
                    guidance: renderOptions(
                      source.options.filter((option) => !chosen.includes(option)),
                      {},
                    ),
                  }
                : {}),
            },
            kinds,
            options,
          ),
        });
      }
      next = withChanges(next, changes);
      moved.push({ from: old, source, target });
      log.info("follow moved to the source that replaced its own", {
        from: old.source,
        to: source.source,
        target,
        kept,
      });
    }
    if (moved.length === 0) return;
    for (const { source, target } of moved) {
      await syncRoutines(source, target, followsAt(next, source.source, target));
    }
    await writeStored(next);
    // The old routines go last: one left behind finds no follow and does nothing.
    for (const { from } of moved) await removeRoutinesOf(from.source, from.target);
  };

  /** Says each follow's choices to triage as its service names them now. */
  const refreshGuidance = async (sources: WatchSource[]) => {
    const stored = await readStored();
    const changes = followsIn(stored).flatMap(({ owner, key, source: name, setting }) => {
      const source = sources.find((s) => s.source === name);
      if (!source || !setting.service || collected(source)) return [];
      const next = withChoices(source, setting, setting.service.kinds, setting.service.options);
      return JSON.stringify(next.guidance) === JSON.stringify(setting.guidance)
        ? []
        : [{ owner, key, setting: next }];
    });
    if (changes.length > 0) await writeStored(withChanges(stored, changes));
  };

  /** The follows of one target at a source, whoever's they are: they share its routines. */
  const followsAt = (stored: StoredFollowing, source: string, target: string) =>
    followsIn(stored).filter((f) => f.source === source && f.target === target);

  /** Removes a target's routines. One left behind finds no follow and does nothing. */
  const removeRoutinesOf = async (source: string, target: string): Promise<boolean> => {
    let removed = false;
    for (const routine of await deps.routines.listRoutines()) {
      if (!routine.key?.startsWith(`${FOLLOW_KEY_PREFIX}${source}:${target}:`)) continue;
      try {
        await removeRoutine(routine.id);
        removed = true;
      } catch (error) {
        log.warn("follow routine not removed", { key: routine.key, error: messageOf(error) });
      }
    }
    return removed;
  };

  /**
   * Ends the follows of each source a provider retired, with their routines,
   * and tells each owner once per chat they reported to. A source only
   * missing from the list is never retired: a provider that failed to answer
   * lists none. One a provider lists again is followed as before.
   */
  const retireFollows = async (read: SourcesRead) => {
    const retiredOf = (follow: Follow) =>
      read.watch.some((s) => s.source === follow.source)
        ? undefined
        : read.retired.find((r) => r.source === follow.source);
    const stored = await readStored();
    const ending = followsIn(stored).filter(
      (follow) => !core.registered.has(follow.source) && retiredOf(follow),
    );
    if (ending.length === 0) return;
    // An ended follow still says where the items it already kept go. Stored
    // first: a routine left behind finds no follow and does nothing.
    await writeStored(
      withChanges(
        stored,
        ending.map(({ owner, key, setting }) => ({
          owner,
          key,
          setting: { ...setting, ended: true as const },
        })),
      ),
    );
    for (const follow of ending) await removeRoutinesOf(follow.source, follow.target);
    await syncDigest();
    // One notice per owner and chat the follows reported to.
    const notices = new Map<
      string,
      { owner: ConciergeOwner; chat: string | null; ended: string[]; sources: Set<string> }
    >();
    for (const follow of ending) {
      const { owner, setting, target } = follow;
      const key = `${owner}\u0000${setting.chat ?? ""}`;
      const notice = notices.get(key) ?? {
        owner,
        chat: setting.chat,
        ended: [],
        sources: new Set(),
      };
      const label = retiredOf(follow)?.label ?? follow.source;
      // A source that follows the connected account names no target of its own.
      notice.ended.push(
        target && target !== setting.service?.account ? `${label} ${target}` : label,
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
    raw: WatchSource,
    setting: FollowSetting,
    chat: ConciergeChatRef,
  ): ConciergeFollowDto => {
    const source = offered(raw);
    const options: Record<string, string | boolean | string[]> = {};
    for (const option of source.options) {
      options[option.key] = optionValue(option, setting.service?.options[option.key]);
    }
    const on = kindsOn(source, setting);
    const kinds = source.kinds.map((k) => ({ kind: k.kind, on: on.includes(k.kind) }));
    // A kind on whose subscription at the source is missing gets no events, whatever the source's status.
    const undelivered = source.kinds.filter(
      (k) => on.includes(k.kind) && source.undelivered?.kinds.includes(k.kind),
    );
    const ready = source.status === "ready" && undelivered.length === 0;
    return {
      target: setting.target ?? "",
      state: !ready ? "unavailable" : kinds.some((k) => k.on) ? "active" : "off",
      ...(source.status === "ready" && undelivered.length > 0 && source.undelivered
        ? {
            reason: `${undelivered.map((k) => k.label).join(", ")}: ${source.undelivered.reason}`,
          }
        : {}),
      kinds,
      options,
      preference: setting.preference,
      delivery: { now: setting.now, digest: setting.digest },
      chat,
    };
  };

  /** A setting with the preference and delivery a change gives, checked. */
  const applyWishes = (before: FollowSetting, change: ConciergeFollowChange): FollowSetting => {
    const next: FollowSetting = { ...before };
    if (change.preference !== undefined) {
      const preference = change.preference?.trim() ?? "";
      // One read from an older follow holds its options too and may be longer: kept as it is.
      if (
        preference !== before.preference &&
        preference.length > CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH
      ) {
        throw new Error(
          `preference must be at most ${CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH} characters`,
        );
      }
      next.preference = preference || null;
      // Their own words replace the default line, which they may contradict.
      if (preference) delete next.guidance;
    }
    if (change.delivery !== undefined) {
      const delivery = {
        now: before.now,
        digest: before.digest,
        ...validateDelivery(change.delivery),
      };
      if (!delivery.now && !delivery.digest) {
        throw new Error(
          "delivery needs now or digest on: with both off nothing is told. To stop following, unfollow it.",
        );
      }
      Object.assign(next, delivery);
    }
    return next;
  };

  /** Applies a change to a follow with `kindsBefore` on, checked against its source. */
  const applyChange = (
    raw: WatchSource,
    before: FollowSetting,
    kindsBefore: string[],
    change: ConciergeFollowChange,
  ): FollowSetting => {
    const source = offered(raw);
    let kinds = [...kindsBefore];
    const options = { ...before.service?.options };
    if (change.options) Object.assign(options, validateOptions(source, change.options));
    // An option that a kind requires turns the kind on with it, unless the change says otherwise.
    for (const kind of source.kinds) {
      const requires = kind.requires;
      if (!requires || change.options?.[requires.option] !== requires.value) continue;
      if (change.kinds?.[kind.kind] === undefined && !kinds.includes(kind.kind)) {
        kinds.push(kind.kind);
      }
    }
    for (const [kind, on] of Object.entries(change.kinds ?? {})) {
      if (!source.kinds.some((k) => k.kind === kind)) {
        const names = source.kinds.map((k) => k.kind).join(", ");
        throw new Error(`${source.source} has no kind "${kind}". Its kinds: ${names}.`);
      }
      if (typeof on !== "boolean") throw new Error(`kinds.${kind} must be true or false`);
      kinds = on ? [...new Set([...kinds, kind])] : kinds.filter((k) => k !== kind);
    }
    // A kind that needs an option value the follow does not have is off.
    kinds = kinds.filter((kind) => {
      const requires = source.kinds.find((k) => k.kind === kind)?.requires;
      if (!requires) return true;
      const option = source.options.find((o) => o.key === requires.option);
      return option ? optionValue(option, options[requires.option]) === requires.value : false;
    });
    return withChoices(raw, applyWishes(before, change), kinds, options);
  };

  const ensure = async (
    provider: WatchProvider,
    source: string,
    target: string,
    kinds: string[],
    dryRun: boolean,
  ) => {
    if (kinds.length === 0) return;
    const outcome = await run(provider, "ensure", { source, target, kinds, dryRun });
    if (outcome.status !== "ok") throw new Error(failure(provider.actions.ensure, outcome));
  };

  const ownSource = async (source: string, setting: FollowSetting): Promise<OwnSource> => ({
    source,
    label: core.registered.get(source) ?? source,
    on: !setting.off,
    now: setting.now,
    digest: setting.digest,
    preference: setting.preference,
    chat: await chatRefOf(setting.chat, GUARDIAN_OWNER),
  });

  /**
   * Changes a source core itself sends from. It has no target, kinds or
   * options. What it sends is the guardian's, so no one else may have it.
   */
  const changeOwn = async (
    change: ConciergeFollowChange,
    owner: ConciergeOwner,
    on?: boolean,
  ): Promise<ConciergeFollowDto> => {
    const setting = (await readStored()).follows[GUARDIAN_OWNER]?.[change.source];
    if (owner !== GUARDIAN_OWNER || !setting)
      throw new Error(`Rome cannot follow "${change.source}" for this person.`);
    if (change.target || change.kinds || change.options)
      throw new Error(`${change.source} has no target, kinds or options. Say it in preference.`);
    const { off, ...rest } = keepMovedFrom(setting, {
      ...applyWishes(setting, change),
      ...(change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
    });
    const next: FollowSetting = (on ?? !off) ? rest : { ...rest, off: true };
    await writeStored(
      withChanges(await readStored(), [{ owner, key: change.source, setting: next }]),
    );
    const { now, digest, preference, chat } = await ownSource(change.source, next);
    return {
      target: "",
      state: next.off ? "off" : "active",
      kinds: [],
      options: {},
      preference,
      delivery: { now, digest },
      chat,
    };
  };

  const unserialized = {
    async list(owner = GUARDIAN_OWNER): Promise<ConciergeConnectorsResponse> {
      const [{ services, watch }, stored, connections, rules] = await Promise.all([
        watchSources.read(true),
        readStored(),
        deps.connections(),
        core.rules(owner),
      ]);
      const mine = followsOf(stored, owner);
      const chats = new Map<string, ConciergeChatRef>();
      for (const { setting } of mine) {
        const key = setting.chat ?? "";
        if (!chats.has(key)) chats.set(key, await chatRefOf(setting.chat, owner));
      }
      return {
        connectors: mergeConnectors({
          connections,
          services,
          watch: watch.map(offered).map(({ provider: _provider, source: _source, ...section }) => ({
            ...section,
            kinds: section.kinds.map(({ triggers: _triggers, ...kind }) => kind),
          })),
          followsOf: (service) => {
            const source = watch.find((s) => s.source === service);
            return source
              ? mine
                  .filter((f) => f.source === service)
                  .map(({ setting }) =>
                    toDto(source, setting, chats.get(setting.chat ?? "") as ConciergeChatRef),
                  )
              : [];
          },
        }),
        rules,
      };
    },

    async follow(change: ConciergeFollowChange, owner = GUARDIAN_OWNER) {
      if (core.registered.has(change.source)) return changeOwn(change, owner, true);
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
      const mine = followsOf(stored, owner);
      // A source with no target has one follow, which moves to the account connected now.
      const existing =
        mine.find((f) => f.source === source.source && f.target === target) ??
        mine.find((f) => f.key === keyOf(source, target)) ??
        // A mailbox followed beside another kept its address as its key.
        mine.find((f) => f.source === source.source && !f.setting.service && !source.target);
      const base: FollowSetting = existing?.setting ?? {
        now: true,
        digest: true,
        preference: null,
        guidance: renderOptions(source.options, {}),
        chat: await chatForNewFollow(change.chatId, owner),
        createdAt: Date.now(),
      };
      const kindsBefore = existing
        ? kindsOn(source, base)
        : source.kinds.filter((k) => k.default).map((k) => k.kind);
      const next = keepMovedFrom(base, {
        ...applyChange(source, base, kindsBefore, change),
        target,
        // One that exists moves only when the change names a chat.
        ...(existing && change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
      });
      if (next.service) next.service.account = account;
      const kinds = kindsOn(source, next);
      // Check first, so a refusal (no admin rights for a webhook) leaves nothing behind.
      await ensure(source.provider, source.source, target, kinds, true);
      await ensure(source.provider, source.source, target, kinds, false);
      watchSources.markArmed(source, kinds);
      const written = withChanges(stored, [
        // The one the account before left ended, when this goes back to that account.
        { owner, key: `${source.source}:${target}`, setting: null },
        // What the account before is still owed goes where its follow said.
        ...(existing && existing.target !== target
          ? [
              {
                owner,
                key: `${source.source}:${existing.target}`,
                setting: { ...existing.setting, ended: true as const },
              },
            ]
          : []),
        {
          owner,
          key: existing?.target === target ? existing.key : keyOf(source, target),
          setting: next,
        },
      ]);
      await syncRoutines(source, target, followsAt(written, source.source, target));
      await writeStored(written);
      if (existing && existing.target !== target)
        await syncRoutines(
          source,
          existing.target,
          followsAt(written, source.source, existing.target),
        );
      // Whether this person gets a digest follows whether any follow asks for one.
      if (!existing || change.delivery) await syncDigest();
      return toDto(withArmed(source, kinds), next, await chatRefOf(next.chat, owner));
    },

    async configure(change: ConciergeFollowChange, owner = GUARDIAN_OWNER) {
      if (core.registered.has(change.source)) return changeOwn(change, owner);
      const source = await sourceOf(change.source);
      const stored = await readStored();
      const target = change.target?.trim() || (source.target ? "" : (source.account ?? ""));
      const existing = followsAt(stored, source.source, target).find((f) => f.owner === owner);
      if (!existing) return null;
      const before = kindsOn(source, existing.setting);
      const next = keepMovedFrom(existing.setting, {
        ...applyChange(source, existing.setting, before, change),
        ...(change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
      });
      const added = kindsOn(source, next).filter((k) => !before.includes(k));
      if (added.length > 0 && source.status === "ready") {
        await ensure(source.provider, source.source, target, added, false);
        watchSources.markArmed(source, added);
      }
      const written = withChanges(stored, [{ owner, key: existing.key, setting: next }]);
      await syncRoutines(source, target, followsAt(written, source.source, target));
      await writeStored(written);
      if (change.delivery) await syncDigest();
      return toDto(
        withArmed(source, source.status === "ready" ? added : []),
        next,
        await chatRefOf(next.chat, owner),
      );
    },

    async unfollow(sourceName: string, rawTarget: string, owner = GUARDIAN_OWNER) {
      if (core.registered.has(sourceName)) {
        await changeOwn({ source: sourceName }, owner, false);
        return { removed: true };
      }
      const stored = await readStored();
      const target = rawTarget.trim();
      const mine = followsOf(stored, owner).filter((f) => f.source === sourceName);
      // With no target it is the connected mailbox's follow, then the source's
      // own, then a mailbox left under its address.
      const mailboxes = mine.filter((f) => !f.setting.service);
      const account =
        !target && mailboxes.length > 1
          ? (await readSources().catch(() => [])).find((s) => s.source === sourceName)?.account
          : null;
      const existing = target
        ? mine.find((f) => f.target === target)
        : (mailboxes.find((f) => account && f.target === account) ??
          mine.find((f) => f.key === sourceName) ??
          mailboxes[0]);
      const followed = existing?.target ?? target;
      // What an ended follow kept is delivered no more either.
      const ended = Object.entries(stored.follows[owner] ?? {}).filter(
        ([key, setting]) =>
          setting.ended &&
          key.split(":", 1)[0] === sourceName &&
          (!target || setting.target === target),
      );
      const gone = [...(existing ? [existing.key] : []), ...ended.map(([key]) => key)];
      const left = withChanges(
        stored,
        gone.map((key) => ({ owner, key, setting: null })),
      );
      // Another person's follow of the same target keeps the routines it needs.
      const others = followsAt(left, sourceName, followed);
      let removed = gone.length > 0;
      if (others.length > 0) {
        const source = (await readSources().catch(() => [])).find((s) => s.source === sourceName);
        if (source) await syncRoutines(source, followed, others);
      } else if (await removeRoutinesOf(sourceName, followed)) {
        removed = true;
      }
      if (gone.length > 0) await writeStored(left);
      if (existing) {
        await syncDigest();
        // Nothing is released yet; the connector answers so (rome-os/rome#1658).
        const provider = (await readSources().catch(() => [])).find(
          (s) => s.source === sourceName,
        )?.provider;
        if (provider && others.length === 0) {
          await run(provider, "release", {
            source: sourceName,
            target: followed,
            consumer: CONSUMER,
          }).catch(() => undefined);
        }
      }
      return { removed };
    },
  };

  /** These follows with each source's label. One that cannot be read now is named by its id. */
  const labelled = async (follows: Follow[]) => {
    if (follows.length === 0) return [];
    const sources = await readSources().catch(() => [] as WatchSource[]);
    return follows.map(({ source, target }) => ({
      source,
      label:
        core.registered.get(source) ?? sources.find((s) => s.source === source)?.label ?? source,
      target,
    }));
  };

  const reconcile = async (read: SourcesRead) => {
    await syncDigest();
    await keepNoPayloads();
    const sources = read.watch;
    for (const source of sources.filter(collected)) {
      await store
        .exclusive(() => removeCollectedRoutines(source))
        .catch((error: unknown) =>
          log.warn("old follow routines not removed", { error: messageOf(error) }),
        );
    }
    await store
      .exclusive(() => retireFollows(read))
      .catch((error: unknown) =>
        log.warn("retired follows not ended", { error: messageOf(error) }),
      );
    // A failed move leaves the follows where they were; the rest still runs.
    await store
      .exclusive(() => moveReplacedFollows(sources))
      .catch((error: unknown) =>
        log.warn("follows not moved to the source that replaced theirs", {
          error: messageOf(error),
        }),
      );
    await store
      .exclusive(() => refreshGuidance(sources))
      .catch((error: unknown) =>
        log.warn("follow guidance not refreshed", { error: messageOf(error) }),
      );
    for (const { source: name, target, setting } of followsIn(await readStored())) {
      const source = sources.find((s) => s.source === name);
      // The mail collector subscribes a collected source, followed or not.
      if (source?.status !== "ready" || collected(source)) continue;
      const kinds = kindsOn(source, setting);
      await ensure(source.provider, name, target, kinds, false).then(
        () => watchSources.markArmed(source, kinds),
        (error: unknown) =>
          log.warn("follow subscription not restored", {
            source: name,
            target,
            error: messageOf(error),
          }),
      );
    }
  };

  const following: ConciergeFollowing = {
    rules: core.rules,
    setRules: core.setRules,
    timezone: core.timezone,
    setTimezone: core.setTimezone,
    quietUntil: core.quietUntil,
    moveToMainChat: core.moveToMainChat,
    restoreToChat: core.restoreToChat,
    onChange: store.onChange,
    connectedServices: watchSources.connectedServices,
    list: unserialized.list,
    follow: (change, owner) => store.exclusive(() => unserialized.follow(change, owner)),
    configure: (change, owner) => store.exclusive(() => unserialized.configure(change, owner)),
    unfollow: (source, target, owner) =>
      store.exclusive(() => unserialized.unfollow(source, target, owner)),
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

    async ownSources(owner) {
      if (owner !== GUARDIAN_OWNER) return [];
      const mine = (await readStored()).follows[owner] ?? {};
      return Promise.all(
        Object.entries(mine)
          .filter(([source]) => core.registered.has(source))
          .map(([source, setting]) => ownSource(source, setting)),
      );
    },

    async isFollowing(source, owner) {
      return followsOf(await readStored(), owner).some((f) => f.source === source);
    },

    // Read outside the write queue: the labels may ask the providers, and a
    // slow one must not hold up an archive, unarchive or delete behind it.
    followsOfChat: async (chatId, owner) =>
      labelled(followsOf(await readStored(), owner).filter((f) => f.setting.chat === chatId)),
    followsMovedFrom: async (chatId, mainChat, owner) =>
      labelled(
        followsOf(await readStored(), owner).filter(
          ({ setting }) => setting.movedFrom === chatId && setting.chat === mainChat,
        ),
      ),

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
        const { chat, createdAt } = follow.setting;
        if ((await chatRefOf(chat, owner)).id !== chatId) continue;
        const { label, state } = followShownWith(watchSources.last(), follow);
        items.push({
          kind: "follow",
          source: follow.source,
          label,
          target: follow.target,
          state,
          digestTimes: [...digestTimes].sort(),
          nextAt,
          ...(createdAt !== undefined ? { createdAt } : {}),
        });
      }
      // A chat with no follows shows nothing the sources decide.
      if (items.length > 0) watchSources.refreshIfStale();
      return items;
    },
  };
  service.attachFollowing(following);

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
      const follows = followsAt(await readStored(), source, target);
      if (follows.length === 0) return { status: "ok", data: { ignored: "not followed" } };
      const watchedSource = (await readSources()).find((s) => s.source === source);
      const provider = watchedSource?.provider;
      if (!provider) return { status: "ok", data: { ignored: "no provider watches it now" } };
      // A routine made before its source was collected: `receive` gets the event.
      if (collected(watchedSource)) {
        return { status: "ok", data: { ignored: "it reaches its follows when collected" } };
      }
      const results: Record<string, string>[] = [];
      for (const follow of follows) {
        // The event itself (a whole mail, say) stays out of the execution record.
        const outcome = await run(
          provider,
          "normalize",
          {
            source,
            eventName,
            payload,
            account: follow.setting.service?.account ?? "",
            kinds: kindsOn(watchedSource, follow.setting),
          },
          { omitFromRecord: ["payload"] },
        );
        if (outcome.status !== "ok") {
          return { status: "error", error: failure(provider.actions.normalize, outcome) };
        }
        const normalized = outcome.data as
          | { keep: false; reason: string }
          | { keep: true; event: Record<string, unknown> }
          | undefined;
        if (!normalized?.keep) {
          results.push({ ignored: normalized?.reason ?? "dropped" });
          continue;
        }
        const item = itemOf(
          normalized.event,
          watchedSource,
          follow.setting.service?.account ?? "",
          target,
        );
        results.push(
          (await core.send(source, [item], follow.owner)) > 0
            ? { queued: String(normalized.event.kind) }
            : { ignored: "already received" },
        );
      }
      return { status: "ok", data: results.length === 1 ? results[0] : { results } };
    },
  });
  registerFollowingActions(deps.actions, following, callingChat, callingOwner);

  return {
    async receive(source, account, event, recordKey) {
      await core.send(source.source, [{ ...itemOf(event, source, account, account), recordKey }]);
    },
    reconcile,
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
      "Everything about what the Concierge follows for the guardian, in one structure: every service (connected or not, with what is missing), its account, what is followed there with its current settings, and the rules. Pass service for that service's watch catalog too: its target format, kinds and options, which a follow card is built from. `own`, when there, lists what Rome itself sends rather than a service; it is changed by its `source` like any follow, with preference, delivery and chatId only.",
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
        const owner = await callingOwner();
        const own = service ? [] : await following.ownSources(owner);
        return {
          status: "ok",
          data: {
            ...agentViewOf(await following.list(owner), service),
            ...(own.length > 0 ? { own } : {}),
          },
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
