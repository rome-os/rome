// What the Concierge follows: the mailboxes. This module lists and changes the
// follows; their items come from the mail collector
// (concierge/mail-collector.ts) and go to Following (following.ts), which
// knows none of this. It also ends the follows that older versions kept of
// other services.

import {
  CONCIERGE_FOLLOW_PREFERENCE_MAX_LENGTH,
  type ConciergeChatRef,
  type ConciergeConnectorsResponse,
  type ConciergeFollowChange,
  type ConciergeFollowDelivery,
  type ConciergeFollowDto,
  type ConciergeFollowRules,
} from "@rome/api-types/concierge";
import type { TaskListFollowItem } from "@rome/api-types/task-list";
import { withoutSessionActor } from "../access/session-actor.js";
import type { ConnectionView } from "../api/routes/connections.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import type { Action } from "../apps/actions/types.js";
import { createLogger } from "../logger.js";
import { type ConciergeOwner, GUARDIAN_OWNER, storedChatId } from "../webchat/owner.js";
import { parseQuietHours } from "./alerts.js";
import type { ComposioServices } from "./composio-services.js";
import { agentViewOf, mergeConnectors, NEW_MAIL, type ProviderService } from "./connectors.js";
import {
  type FollowSetting,
  MAIL_GUIDANCE,
  type StoredFollowing,
  wordsOfMailOptions,
} from "./follow-settings.js";
import { type Following } from "./following.js";
import { MAIN_CHAT_NAME, mainChatIdOf } from "./main-chat.js";
import type { ConciergeService } from "./service.js";
import type { WatchSource, WatchSources } from "./watch-sources.js";

const log = createLogger("concierge-service-follows");

/** How long after boot the follows of older versions are moved or ended, and how often after. */
const UPGRADE_DELAY_MS = 60_000;
const UPGRADE_INTERVAL_MS = 6 * 60 * 60_000;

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
/** The Gmail source older versions had through Composio, which Rome's own Gmail replaced. */
export const COMPOSIO_GMAIL = "gmail";

/**
 * The services older versions could follow, by the name their follows have,
 * with the name people read. A service stays here so that a Rome upgraded from
 * such a version tells its people which follows ended.
 */
const RETIRED_SERVICES: Readonly<Record<string, string>> = {
  github: "GitHub",
  googlecalendar: "Google Calendar",
  linear: "Linear",
  notion: "Notion",
  stripe: "Stripe",
};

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

/** `next`, without where an archive moved it from once it reports to another chat than `before`. */
const keepMovedFrom = (before: FollowSetting, next: FollowSetting): FollowSetting => {
  if (next.chat === before.chat || next.movedFrom === undefined) return next;
  const { movedFrom: _, ...moved } = next;
  return moved;
};

export interface ServiceFollowsDeps {
  /** The mailboxes that can be followed. */
  sources: WatchSources;
  /** The services Composio connects, listed beside Rome's own connections. */
  composio: ComposioServices;
  actions: { register(action: Action): void };
  /** Rome's connections and placeholders, as `GET /connections` lists them. */
  connections(): Promise<ConnectionView[]>;
  /**
   * The chat whose turn called a follow action, when a turn did. Reads the
   * action's own context unless a test gives it.
   */
  callingChat?: () => string | null;
  /** Called after each {@link ServiceFollows.refresh} settled the follows of older versions. */
  refreshed?: () => Promise<void>;
}

/** What only the wiring reaches of the follows. */
export interface ServiceFollows {
  /**
   * Reads the mailboxes again, and moves or ends the follows of older
   * versions. It runs by itself after boot and periodically. Call it when a
   * mailbox is connected or disconnected.
   */
  refresh(): Promise<void>;
  stop(): void;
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
  /**
   * Follows a target for the guardian unless `chosen` answers true. No follow
   * changes between its answer and the follow. Answers whether it followed.
   */
  followUnless(change: ConciergeFollowChange, chosen: () => Promise<boolean>): Promise<boolean>;
  /** Changes a follow that exists. Null when it does not. */
  configure(
    change: ConciergeFollowChange,
    owner?: ConciergeOwner,
  ): Promise<ConciergeFollowDto | null>;
  /** Stops following. The service sends the mailbox's new mail on while a routine or another
   *  person wants it. */
  unfollow(source: string, target: string, owner?: ConciergeOwner): Promise<{ removed: boolean }>;
  /**
   * Whether a connection's mailbox can be followed now, read fresh: `ready` once it
   * is, with the address a follow names it by; `waiting` while it is not ready yet;
   * `none` for anything but a mailbox.
   */
  sourceStatus(
    source: string,
    connectionId: string,
  ): Promise<{ status: "ready"; target: string } | { status: "waiting" | "none" }>;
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
   * The owner's follows whose alerts go to Concierge chat `chatId`. Each
   * follow's state comes from the mailboxes read last, without waiting for them; when that read is stale another
   * starts, and `onChange` tells when it changes a follow's state. A follow of a
   * chat that is archived or gone counts as its owner's main chat's.
   */
  followsIn?(chatId: string, owner: ConciergeOwner): Promise<TaskListFollowItem[]>;
  /**
   * The Composio services that are connected, working or broken, as read last
   * ({@link ComposioServices.connected}).
   */
  connectedServices?(): ProviderService[] | null;
  /**
   * Calls `listener` whenever a follow or the rules are written, or a read of
   * the mailboxes changes a follow's state. Returns the unsubscribe.
   */
  onChange?(listener: () => void): () => void;
  /** What `owner` follows that reports to Concierge chat `chatId`, with each source's label. */
  followsOfChat(
    chatId: string,
    owner: ConciergeOwner,
  ): Promise<{ source: string; label: string; target: string }[]>;
}

/** Checks a change of the rules. Throws with what is wrong. */
export function validateRulesChange(input: Record<string, unknown>): Partial<ConciergeFollowRules> {
  const change: Partial<ConciergeFollowRules> = {};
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

/** Whether both are the address of one mailbox. */
const sameAddress = (one: string | undefined, other: string) =>
  one?.toLowerCase() === other.toLowerCase();

/** Whether a follow is at `target`: an address in any case, or exactly what another service names. */
const isAt = ({ target, service }: FollowSetting, asked: string) =>
  service ? target === asked : sameAddress(target, asked);

/** The mailbox with `address`. What it says itself goes before what its sign-in says. */
const mailboxAt = (mailboxes: readonly WatchSource[], address: string) =>
  mailboxes.find((s) => sameAddress(s.account, address)) ??
  mailboxes.find((s) => s.status !== "ready" && sameAddress(s.address, address));

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * What an owner reads once the follows of retired services end: what is no
 * longer followed, and for GitHub, what to ask for instead. Rome's own words,
 * in the guardian's language.
 */
export function retiredNotice(
  ended: readonly string[],
  sources: ReadonlySet<string>,
  language: string | null,
): string {
  const zh = language?.startsWith("zh") === true;
  const lines = zh
    ? [
        `Rome 不再关注这些了：${ended.join("、")}。`,
        ...(sources.has("github")
          ? [
              "想继续知道 GitHub 的动静，可以跟我说「每天早上汇总我的 PR 和 issue」，或者「这个 PR 的 CI 跑完告诉我」。",
            ]
          : []),
      ]
    : [
        `Rome no longer follows these: ${ended.join(", ")}.`,
        ...(sources.has("github")
          ? [
              'To keep up with GitHub, ask me "Every morning, sum up my PRs and issues", or "Tell me when this PR\'s CI finishes".',
            ]
          : []),
      ];
  return lines.join("\n");
}

/** Lists and changes the follows, and registers the follow actions. */
export function startServiceFollows(
  service: ConciergeService,
  core: Following,
  deps: ServiceFollowsDeps,
): ServiceFollows {
  const callingChat = deps.callingChat ?? callingChatOfAction;
  const { sources: watchSources, composio } = deps;

  /** The mailboxes of one service, at least one. */
  const mailboxesOf = async (name: string, fresh = false): Promise<WatchSource[]> => {
    const sources = await watchSources.read(fresh);
    const found = sources.filter((s) => s.source === (name === COMPOSIO_GMAIL ? "google" : name));
    if (found.length === 0) {
      const names = [...new Set(sources.map((s) => s.source))].join(", ") || "none";
      throw new Error(
        `Rome cannot follow "${name}". Sources that can be followed: ${names}. ${CONCIERGE_FOLLOWING_ACTIONS.list} says what each one needs.`,
      );
    }
    return found;
  };

  /** The mailbox `target` names among those of one service, which may be left out while it has one. */
  const mailboxNamed = (mailboxes: WatchSource[], target: string | undefined): WatchSource => {
    const [first, ...others] = mailboxes as [WatchSource, ...WatchSource[]];
    if (others.length === 0) return first;
    const named = target && mailboxAt(mailboxes, target);
    if (named) return named;
    const all = mailboxes.map((s) => s.address ?? "one that is not ready").join(", ");
    throw new Error(
      target
        ? `${first.label} has no mailbox ${target}. It has: ${all}.`
        : `${first.label} has more than one mailbox, so set target to the one it is about: ${all}.`,
    );
  };

  /** The mailbox a follow takes mail from, if it is connected and Rome knows its address. */
  const mailboxOf = (sources: readonly WatchSource[], { source, target }: Follow) =>
    mailboxAt(
      sources.filter((s) => s.source === source),
      target,
    );

  /** Where the list shows a follow: at its mailbox, else at one it could be, such as one
   *  whose address Rome cannot read, so that it can still be seen and ended. */
  const shownAt = (sources: readonly WatchSource[], follow: Follow) => {
    const mailboxes = sources.filter((s) => s.source === follow.source);
    return (
      mailboxOf(mailboxes, follow) ?? mailboxes.find((s) => s.status !== "ready") ?? mailboxes[0]
    );
  };

  /** A source's name as people read it; one Rome does not know keeps its id. */
  const labelOf = (source: string): string =>
    watchSources.labels.get(source) ?? RETIRED_SERVICES[source] ?? source;

  const { store } = core;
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
   * A follow's state from the mailboxes read. Before the first read, only what
   * is stored decides it.
   */
  const stateWith = (
    sources: readonly WatchSource[] | null,
    follow: Follow,
  ): ConciergeFollowDto["state"] => {
    const stored = follow.setting.off ? "off" : "active";
    if (!sources) return stored;
    const mailbox = mailboxOf(sources, follow);
    return mailbox?.status === "ready" ? stored : "unavailable";
  };
  // Tells the task lists when a new read changes a follow's state, so a client
  // never works out from the connector list whether a follow is delivered.
  watchSources.onRead((before, after) => {
    void readStored()
      .then((stored) => {
        const changed = followsIn(stored).some(
          (follow) => stateWith(before, follow) !== stateWith(after, follow),
        );
        if (changed) store.tellChanged();
      })
      .catch((error: unknown) =>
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

  /**
   * Moves the follows of Composio's Gmail to Rome's own, keeping each follow's
   * chat, owner and words. They wait until Gmail reads its only account, which
   * they then follow. An owner who follows Gmail already keeps that follow alone,
   * and Composio's is dropped, also with several accounts.
   */
  const moveComposioGmail = async () => {
    const [gmail, ...others] = watchSources.last()?.filter((s) => s.source === "google") ?? [];
    const several = others.length > 0;
    const account = several ? undefined : gmail?.account;
    if (!account && !several) return;
    const stored = await readStored();
    const old = followsIn(stored).filter((follow) => follow.source === COMPOSIO_GMAIL);
    let next = stored;
    for (const { owner, key, setting } of old) {
      const taken = followsOf(next, owner).some((follow) => follow.source === "google");
      if (!taken && !account) continue;
      const { service: kept, guidance: _, ...rest } = setting;
      next = withChanges(next, [
        { owner, key, setting: null },
        ...(taken || !account
          ? []
          : [
              {
                owner,
                key: "google",
                setting: {
                  ...rest,
                  ...wordsOfMailOptions(setting.preference, kept?.options ?? {}),
                  target: account,
                  ...(sameAddress(setting.target, account) ? {} : { createdAt: Date.now() }),
                },
              },
            ]),
      ]);
    }
    if (next === stored) return;
    await writeStored(next);
    log.info("follows of Composio's Gmail moved", { follows: old.length });
  };

  /**
   * Ends the follows of services that can no longer be followed, and tells
   * each owner once per chat they reported to. Only such a follow kept what
   * its `service` took.
   */
  const endRetiredFollows = async () => {
    const stored = await readStored();
    const ending = followsIn(stored).filter(
      ({ source, setting }) =>
        setting.service && source !== COMPOSIO_GMAIL && !watchSources.labels.has(source),
    );
    if (ending.length === 0) return;
    // An ended follow still says where the items it already kept go.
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
      const label = labelOf(follow.source);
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
    source: WatchSource | undefined,
    setting: FollowSetting,
    chat: ConciergeChatRef,
  ): ConciergeFollowDto => ({
    target: setting.target ?? "",
    state: source?.status !== "ready" ? "unavailable" : setting.off ? "off" : "active",
    kinds: [{ kind: NEW_MAIL.kind, on: !setting.off }],
    options: {},
    preference: setting.preference,
    delivery: { now: setting.now, digest: setting.digest },
    chat,
  });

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

  /** Applies a change to a mailbox's follow. Its one kind says whether it is on. */
  const applyChange = (
    source: string,
    before: FollowSetting,
    change: ConciergeFollowChange,
  ): FollowSetting => {
    const [option] = Object.keys(change.options ?? {});
    if (option) {
      throw new Error(`${source} has no option "${option}". Say it in preference.`);
    }
    for (const [kind, on] of Object.entries(change.kinds ?? {})) {
      if (kind !== NEW_MAIL.kind) {
        throw new Error(`${source} has no kind "${kind}". Its kinds: ${NEW_MAIL.kind}.`);
      }
      if (typeof on !== "boolean") throw new Error(`kinds.${kind} must be true or false`);
    }
    const { off, ...next } = applyWishes(before, change);
    return (change.kinds?.[NEW_MAIL.kind] ?? !off) ? next : { ...next, off: true };
  };

  /** Stores a follow of the mailbox, once its service sends its new mail. A refusal stores
   *  nothing. */
  const writeOnceSent = async (source: WatchSource, stored: StoredFollowing) => {
    const answer = await source.listen();
    if (!answer.ok) throw new Error(answer.error);
    try {
      await writeStored(stored);
    } finally {
      await answer.release();
    }
  };

  const unserialized = {
    async list(owner = GUARDIAN_OWNER): Promise<ConciergeConnectorsResponse> {
      const [services, sources, stored, connections, rules] = await Promise.all([
        composio.list(),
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
          sources,
          followsOf: (source) =>
            mine
              .filter((f) => shownAt(sources, f) === source)
              .map((f) =>
                toDto(
                  mailboxOf(sources, f),
                  f.setting,
                  chats.get(f.setting.chat ?? "") as ConciergeChatRef,
                ),
              ),
        }),
        rules,
      };
    },

    async follow(change: ConciergeFollowChange, owner = GUARDIAN_OWNER) {
      const mailboxes = await mailboxesOf(change.source, true);
      const asked = change.target?.trim();
      const source = mailboxNamed(mailboxes, asked);
      if (source.status !== "ready" || !source.account) {
        throw new Error(
          `${source.label} cannot be followed now: ${source.statusReason ?? source.status}`,
        );
      }
      const target = source.account;
      if (asked && asked.toLowerCase() !== target.toLowerCase()) {
        // The connected account itself; naming another one is a mistake to say out loud.
        throw new Error(
          `${source.label} follows the account connected to Rome, ${target}, not ${asked}. Leave target out.`,
        );
      }
      const stored = await readStored();
      const mine = followsOf(stored, owner).filter((f) => f.source === source.source);
      const own = mine.find((f) => sameAddress(f.target, target));
      const alone = mailboxes.length === 1;
      const existing =
        own ??
        // A service's only mailbox takes over the follow of the one before it. Of several, none
        // tells which that was.
        (alone && mine.length === 1 ? mine[0] : undefined);
      // Followed before another one took its place, it starts from what it had then.
      const left =
        existing || (alone && mine.length === 0)
          ? undefined
          : stored.follows[owner]?.[`${source.source}:${target}`];
      const { ended: _, ...before } = left ?? {
        now: true,
        digest: true,
        preference: null,
        guidance: MAIL_GUIDANCE,
      };
      const base: FollowSetting = existing?.setting ?? {
        ...before,
        chat: left && !change.chatId ? left.chat : await chatForNewFollow(change.chatId, owner),
        createdAt: Date.now(),
      };
      const next = keepMovedFrom(base, {
        ...applyChange(source.source, base, change),
        target,
        // Another mailbox's follow says nothing of when this one's mail counts from.
        ...(existing && !own ? { createdAt: Date.now() } : {}),
        // One that exists moves only when the change names a chat.
        ...(existing && change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
      });
      const write = next.off
        ? writeStored
        : (after: StoredFollowing) => writeOnceSent(source, after);
      await write(
        withChanges(stored, [
          // The one the account before left ended, when this goes back to that account.
          { owner, key: `${source.source}:${target}`, setting: null },
          // One of Composio's Gmail that waits gives way to it.
          ...(source.source === "google"
            ? followsOf(stored, owner)
                .filter((f) => f.source === COMPOSIO_GMAIL)
                .map(({ key }) => ({ owner, key, setting: null }))
            : []),
          // What the account before is still owed goes where its follow said.
          ...(existing && !own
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
            key:
              own?.key ??
              (existing || !mine.some((f) => f.key === source.source)
                ? source.source
                : `${source.source}:${target}`),
            setting: next,
          },
        ]),
      );
      return toDto(source, next, await chatRefOf(next.chat, owner));
    },

    async configure(change: ConciergeFollowChange, owner = GUARDIAN_OWNER) {
      const asked = change.target?.trim();
      // One that names no mailbox must not miss a mailbox connected just now.
      const mailboxes = await mailboxesOf(change.source, !asked);
      const stored = await readStored();
      const target = asked || (mailboxNamed(mailboxes, undefined).account ?? "");
      const existing = followsOf(stored, owner).find(
        (f) => f.source === mailboxes[0]?.source && sameAddress(f.target, target),
      );
      if (!existing) return null;
      const source = mailboxOf(mailboxes, existing);
      const before = existing.setting;
      const next = keepMovedFrom(before, {
        ...applyChange(existing.source, before, change),
        ...(change.chatId ? { chat: await storedChatOf(change.chatId, owner) } : {}),
      });
      const after = withChanges(stored, [{ owner, key: existing.key, setting: next }]);
      await (before.off && !next.off && source?.status === "ready"
        ? writeOnceSent(source, after)
        : writeStored(after));
      return toDto(source, next, await chatRefOf(next.chat, owner));
    },

    async unfollow(sourceName: string, rawTarget: string, owner = GUARDIAN_OWNER) {
      const stored = await readStored();
      const target = rawTarget.trim();
      const mine = followsOf(stored, owner).filter((f) => f.source === sourceName);
      // With no target it is the connected mailbox's follow, or the only one there is
      // while none can say its address.
      const mailboxes = mine.filter((f) => !f.setting.service);
      const connected = target
        ? []
        : (await watchSources.read(true)).filter((s) => s.source === sourceName);
      // Its own address only: what its sign-in says could be another's.
      const account = connected.length > 0 ? mailboxNamed(connected, undefined).account : undefined;
      const own = mine.find((f) => isAt(f.setting, target || account || ""));
      if (!target && !own && mailboxes.length > 1)
        throw new Error(
          `More than one mailbox is followed, so set target to the one it is about: ${mailboxes.map((f) => f.target).join(", ")}.`,
        );
      const existing =
        target || account ? own : (mine.find((f) => f.key === sourceName) ?? mailboxes[0]);
      // What an ended follow kept is delivered no more either.
      const ended = Object.entries(stored.follows[owner] ?? {}).filter(
        ([key, setting]) =>
          setting.ended &&
          key.split(":", 1)[0] === sourceName &&
          (!target || isAt(setting, target)),
      );
      const gone = [...(existing ? [existing.key] : []), ...ended.map(([key]) => key)];
      if (gone.length === 0) return { removed: false };
      await writeStored(
        withChanges(
          stored,
          gone.map((key) => ({ owner, key, setting: null })),
        ),
      );
      return { removed: true };
    },
  };

  const labelled = (follows: Follow[]) =>
    follows.map(({ source, target }) => ({ source, label: labelOf(source), target }));

  const refresh = async () => {
    await watchSources.read(true);
    for (const upgrade of [endRetiredFollows, moveComposioGmail]) {
      // One that fails leaves the follows as they were, for the next refresh.
      await store
        .exclusive(upgrade)
        .catch((error: unknown) =>
          log.warn("follows of an older version not taken up", { error: messageOf(error) }),
        );
    }
    await deps.refreshed?.();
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
    connectedServices: composio.connected,
    list: unserialized.list,
    follow: (change, owner) => store.exclusive(() => unserialized.follow(change, owner)),
    followUnless: (change, chosen) =>
      store.exclusive(async () => {
        if (await chosen()) return false;
        await unserialized.follow(change);
        return true;
      }),
    configure: (change, owner) => store.exclusive(() => unserialized.configure(change, owner)),
    unfollow: (source, target, owner) =>
      store.exclusive(() => unserialized.unfollow(source, target, owner)),
    async sourceStatus(name, connectionId) {
      const source = (await watchSources.read(true)).find(
        (s) => s.source === name && (!s.connectionId || s.connectionId === connectionId),
      );
      if (!source) return { status: "none" };
      return source.status === "ready" && source.account
        ? { status: "ready", target: source.account }
        : { status: "waiting" };
    },

    followsOfChat: async (chatId, owner) =>
      labelled(followsOf(await readStored(), owner).filter((f) => f.setting.chat === chatId)),
    followsMovedFrom: async (chatId, mainChat, owner) =>
      labelled(
        followsOf(await readStored(), owner).filter(
          ({ setting }) => setting.movedFrom === chatId && setting.chat === mainChat,
        ),
      ),

    async followsIn(chatId, owner) {
      // The panel answers at once from the mailboxes read last: asking them
      // costs a round trip to each service. When that read is stale it starts
      // another, and tells the list if a follow shows otherwise.
      const stored = await readStored();
      const items: TaskListFollowItem[] = [];
      for (const follow of followsOf(stored, owner)) {
        const { chat, createdAt } = follow.setting;
        if ((await chatRefOf(chat, owner)).id !== chatId) continue;
        items.push({
          kind: "follow",
          source: follow.source,
          label: labelOf(follow.source),
          target: follow.target,
          state: stateWith(watchSources.last(), follow),
          digestTimes: [],
          nextAt: null,
          ...(createdAt !== undefined ? { createdAt } : {}),
        });
      }
      // A chat with no follows shows nothing the mailboxes decide.
      if (items.length > 0) watchSources.refreshIfStale();
      return items;
    },
  };
  service.attachFollowing(following);

  registerFollowingActions(deps.actions, following, callingChat, callingOwner);

  const run = () => {
    // Read before a turn asks, so the first one after boot names these services too.
    void composio.list();
    void refresh().catch((error: unknown) =>
      log.warn("mailboxes not read", { error: messageOf(error) }),
    );
  };
  const first = withoutSessionActor(() => setTimeout(run, UPGRADE_DELAY_MS));
  const timer = withoutSessionActor(() => setInterval(run, UPGRADE_INTERVAL_MS));
  first.unref?.();
  timer.unref?.();
  return {
    refresh,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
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
    description: "The mailbox's address. It may be left out while the service has one mailbox.",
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
      "Where its items go: now (an important one is told at once) and digest (its mail goes into the daily brief). A switch left out keeps its value; both off is refused.",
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
 * list in apps/actions/engine.ts).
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
      "The guardian's mail alerts in one structure: every service (connected or not, with what is missing) and its account, for a Gmail or Outlook mailbox its alerts (`follows`) with their current settings, and the rules. Pass service for that service's kinds too.",
      "read-only",
    ),
    inputSchema: {
      type: "object",
      properties: {
        service: {
          type: "string",
          description: "One service, as the list names it, with its kinds.",
        },
      },
    },
    execute: async (args) => {
      try {
        const service = typeof args.service === "string" && args.service ? args.service : undefined;
        const owner = await callingOwner();
        return { status: "ok", data: agentViewOf(await following.list(owner), service) };
      } catch (error) {
        return errorOf(error);
      }
    },
  });
  actions.register({
    config: followingActionConfig(
      CONCIERGE_FOLLOWING_ACTIONS.follow,
      "Turn on the guardian's mail alerts for a connected Gmail or Outlook mailbox. Only a mailbox can be followed. What is left out keeps its value, or its default when alerts were off. Turning them on again is harmless.",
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
      `Turn off the guardian's mail alerts for a mailbox. Take source and target from ${CONCIERGE_FOLLOWING_ACTIONS.list}.`,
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
      "Change the guardian's mail alerts when they ask. With source (and target), change that mailbox's preference or delivery (now: important mail told at once; digest: its mail in the daily brief; one stays on), or move its alerts to another Concierge chat with chatId. One rule holds for every mailbox: quietHours (a daily window in which nothing urgent is told, null for off).",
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
      },
    },
    execute: async (args) => {
      try {
        const owner = await callingOwner();
        const data: Record<string, unknown> = {};
        const rulesChange = validateRulesChange(args);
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
        // Last, so a change that is refused leaves the rules as they were.
        if (Object.keys(rulesChange).length > 0)
          data.rules = await following.setRules(rulesChange, owner);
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
