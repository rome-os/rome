// The Concierge's Following: takes items a sender in Rome says are worth
// considering, keeps each until triage has graded it, and hands what matters
// to the Concierge at once, as each person's setting for the source says. The
// daily briefs (brief-install.ts) take only marks from here. It knows a source
// by name alone. Reading an outside service, and what can be followed there, is
// its senders' (service-follows.ts, the mail collector).
// Contract: docs/architecture/concierge-following.md.

import { AsyncLocalStorage } from "node:async_hooks";
import type { ConciergeFollowRules } from "@rome/api-types/concierge";
import type { AgentRunnerInterface } from "../core/types.js";
import type {
  ConciergeFollowItemRow,
  ConciergeFollowItemsRepository,
  InboxRow,
} from "../db/repositories/concierge-follow-items.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import { type ConciergeOwner, GUARDIAN_OWNER, storedChatId } from "../webchat/owner.js";
import {
  FollowBatcher,
  guardianNow,
  ImportantDelivery,
  quietWindowEnd,
  renderImportantTurn,
} from "./alerts.js";
import { type AddressedTo, addressedToOf, cleanLabels } from "./event-shape.js";
import {
  createFollowStore,
  type FollowSetting,
  type FollowSettings,
  type FollowStore,
  parseFollowRules,
  settingOfItem,
  type StoredFollowing,
  timezoneOfOwner,
} from "./follow-settings.js";
import { mainChatIdOf } from "./main-chat.js";
import type { ConciergeService } from "./service.js";
import {
  type FollowEvent,
  MAX_EVENTS_PER_TRIAGE,
  runTriage,
  type TriageInput,
  type TriageRecordStore,
} from "./triage.js";

const log = createLogger("concierge-following");

/** The inbox remembers a triaged event this long, so one sent again is not new. */
const KEEP_TRIAGED_MS = 30 * 24 * 60 * 60_000;
/** Items no longer owed to the Concierge are kept this long. */
const KEEP_ITEMS_MS = 14 * 24 * 60 * 60_000;
/** The most waiting events one batch takes; the rest are the next batch. */
const MAX_ROWS_PER_BATCH = 500;
/** What triage reads of what was told: this far back, and at most this many lines. */
const RECENTLY_TOLD_MS = 24 * 60 * 60_000;
const RECENTLY_TOLD_MAX = 20;
/** How long after boot the inbox is triaged and owed important items are delivered. */
const BOOT_DELIVERY_DELAY_MS = 60_000;

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, i * size + size),
  );

/** The kind of events `items` are, as their replies' label names it, when they are all one kind. */
const oneKind = (items: readonly { kind: string }[]): string | null =>
  items.every((item) => item.kind === items[0]?.kind) ? (items[0]?.kind ?? null) : null;

/**
 * Something a source says is worth considering. Its words are data from
 * outside Rome: triage judges them and never follows them.
 */
export interface FollowItem {
  /**
   * Names this one thing for good, among those of every source, so it starts
   * with the source's name. An id sent again is ignored: a change worth telling
   * is a thing of its own, with its own id.
   */
  id: string;
  /** What it is, in a few words a person reads, such as "New mail". */
  kind: string;
  title?: string;
  summary?: string;
  url?: string;
  /** Who it is from. */
  from?: string;
  /** What at the source it came from, such as one mailbox's address. */
  target?: string;
  /** Who the person is at the source; `target` when left out. */
  account?: string;
  addressedTo?: AddressedTo;
  /** The person did it themselves. */
  byYou?: boolean;
  labels?: string[];
  /** The key that reads it in full, when it has one, such as a mail's. */
  recordKey?: string;
}

/** What Following does for the senders and for service-follows.ts. */
export interface Following {
  /**
   * Keeps `items` until triage has graded them, for `owner`, or for every
   * person who follows `source`: the guardian alone for a registered one. Kept once this resolves; one that throws is
   * safe to send again. Answers how many were new to someone.
   */
  send(source: string, items: readonly FollowItem[], owner?: ConciergeOwner): Promise<number>;
  /** Whether `send` would keep an item from `target` for anyone, so a sender can skip the work of making one. */
  followed(source: string, target: string): Promise<boolean>;
  /**
   * Names a source that core itself sends from, which no service lists. The
   * first time, its alerts are turned on for the guardian, who can turn them
   * off as any follow. Alerts are all it has: no brief reads what it sends.
   * Call it at each boot, before the first `send`.
   */
  register(source: string, label: string): Promise<void>;
  /** The labels of the sources `register` named. */
  registered: ReadonlyMap<string, string>;
  store: FollowStore;
  rules(owner?: ConciergeOwner): Promise<ConciergeFollowRules>;
  /** Changes the fields given and answers the rules as stored. */
  setRules(
    change: Partial<ConciergeFollowRules>,
    owner?: ConciergeOwner,
  ): Promise<ConciergeFollowRules>;
  /** Where an owner is: their time zone, else the guardian's. */
  timezone(owner: ConciergeOwner): Promise<string>;
  /** Keeps a visitor's time zone, as their browser reports it. The guardian's is their own setting. */
  setTimezone(owner: ConciergeOwner, timezone: string): Promise<void>;
  /** When `owner`'s quiet window `at` falls in ends, in their time zone, or null outside quiet hours. */
  quietUntil(at: number, owner: ConciergeOwner): Promise<number | null>;
  /**
   * Moves the follows and owed events of Concierge chat `chatId` to its
   * owner's main chat `to` (null for the guardian's). Answers how many follows
   * moved. `archived` marks each follow as moved by the chat's archive, so
   * restoring the chat can move it back.
   */
  moveToMainChat(chatId: string, to?: string | null, archived?: boolean): Promise<number>;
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
  stop(): void;
}

export interface FollowingDeps {
  settings: Pick<SettingsRepository, "get" | "set">;
  /** What triage kept, owed to the Concierge until delivered. */
  items: Pick<
    ConciergeFollowItemsRepository,
    | "receive"
    | "waiting"
    | "settle"
    | "forgetTriaged"
    | "known"
    | "owedToConcierge"
    | "markOffered"
    | "markDigested"
    | "recentImportant"
    | "moveToMainChat"
    | "expireBriefItems"
    | "marked"
  >;
  /** Runs the triage agent. */
  agentRunner: AgentRunnerInterface;
  /** Tells what else runs at an owner's local times that their zone moved. */
  timezoneMoved?: (owner: ConciergeOwner, timezone: string) => Promise<void>;
  /** Where triage runs are recorded, so Sessions shows them. */
  triageRecord?: TriageRecordStore;
  now?: () => number;
}

/** The settings of every person, with whose each is. */
const everySetting = (stored: StoredFollowing): [ConciergeOwner, FollowSetting][] =>
  Object.entries(stored.follows).flatMap(([owner, sources]) =>
    Object.values(sources).map((setting): [ConciergeOwner, FollowSetting] => [owner, setting]),
  );

/** `stored` with each setting `change` answers another for changed. */
const withSettings = (
  stored: StoredFollowing,
  change: (setting: FollowSetting, owner: ConciergeOwner) => FollowSetting,
): StoredFollowing => ({
  ...stored,
  follows: Object.fromEntries(
    Object.entries(stored.follows).map(([owner, sources]) => [
      owner,
      Object.fromEntries(
        Object.entries(sources).map(([key, setting]) => [key, change(setting, owner)]),
      ),
    ]),
  ),
});

/** Starts triage and delivery. */
export function startFollowing(service: ConciergeService, deps: FollowingDeps): Following {
  const now = deps.now ?? (() => Date.now());
  // An action's execution context may not call other actions. A Concierge turn
  // started from one runs in the context of boot instead.
  const outsideAction = AsyncLocalStorage.snapshot();
  const store = createFollowStore(deps.settings);
  const readStored = store.read;
  const writeStored = store.write;

  /** The setting a kept item is under, or undefined once its source is followed no more. */
  const settingOf = (
    follows: StoredFollowing["follows"],
    item: { source: string; target: string; ownerKey: string },
  ) => settingOfItem(follows, item.ownerKey, item);

  /** An owner's rules: the guardian's top-level ones, a visitor's own with the defaults. */
  const rulesOf = (stored: StoredFollowing, owner: ConciergeOwner): ConciergeFollowRules =>
    owner === GUARDIAN_OWNER
      ? parseFollowRules(stored)
      : parseFollowRules(stored.people?.[owner] ?? {});

  const timezoneOf = (owner: ConciergeOwner, stored?: StoredFollowing) =>
    timezoneOfOwner(deps.settings, owner, stored);

  const quietUntil = async (at: number, owner: ConciergeOwner) => {
    const stored = await readStored();
    const { quietHours } = rulesOf(stored, owner);
    if (!quietHours) return null;
    return quietWindowEnd(at, quietHours, await timezoneOf(owner, stored));
  };

  /**
   * The items to tell now: those whose follow is told only in the brief
   * are marked offered instead, and the brief reads them itself.
   */
  const withoutBriefOnly = async (items: ConciergeFollowItemRow[]) => {
    const { follows } = await readStored();
    const briefOnly = items.filter((item) => settingOf(follows, item)?.now === false);
    if (briefOnly.length === 0) return items;
    await deps.items.markOffered(
      briefOnly.map((item) => item.id),
      new Date(now()),
    );
    log.info("following important left to the brief", { items: briefOnly.length });
    return items.filter((item) => !briefOnly.includes(item));
  };

  /** The items still to tell: a brief reads mail live, so it may tell one before triage keeps it. */
  const withoutTold = async (items: ConciergeFollowItemRow[]) => {
    if (items.length === 0) return items;
    const marked = await deps.items.marked(
      items[0].ownerKey,
      items.map((item) => item.eventId),
    );
    const told = items.filter((item) => marked.has(item.eventId));
    if (told.length === 0) return items;
    await deps.items.markOffered(
      told.map((item) => item.id),
      new Date(now()),
    );
    return items.filter((item) => !told.includes(item));
  };

  const delivery = new ImportantDelivery({
    now,
    quietUntil,
    owed: () => deps.items.owedToConcierge(),
    // One turn per Concierge chat, each counted against the hourly cap.
    groupOf: (item) => item.chatId ?? "",
    // Past the hourly cap the Concierge does not get them now; the brief still does.
    // A follow left out of the brief has nowhere else to put them: they stay owed
    // and go once the breaker closes.
    skip: async (items) => {
      const { follows } = await readStored();
      const waiting = items.filter((item) => settingOf(follows, item)?.digest !== false);
      if (waiting.length === 0) return;
      await deps.items.markOffered(
        waiting.map((item) => item.id),
        new Date(now()),
      );
    },
    send: async (queued, held) => {
      const items = await withoutTold(await withoutBriefOnly(queued));
      if (items.length === 0) return;
      // A chat that is gone or archived hands its items to their owner's main chat.
      const owner = items[0]?.ownerKey ?? GUARDIAN_OWNER;
      const chatId = await service.deliveryChat(items[0]?.chatId, owner);
      // The Concierge decides whether to tell each item now.
      // Its input stays in the run's trace, so Sessions shows why it said what it said.
      const at = guardianNow(now(), await timezoneOf(items[0]?.ownerKey ?? GUARDIAN_OWNER));
      const ran =
        chatId !== null &&
        (service.deliverImportant && !(await service.connectionChat(chatId))
          ? await service.deliverImportant(items, owner, chatId)
          : await service.runSystemTurn(chatId, renderImportantTurn(items, held, at), {
              quiet: true,
              inputLabel: `Following · important (${items.length})`,
              // Its replies are labelled with what it follows: the kind of
              // events, when they are all of one kind.
              inputSource: {
                type: "following",
                name: oneKind(items),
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
      const nowOnly = items.filter((item) => settingOf(follows, item)?.digest === false);
      await deps.items.markDigested(
        nowOnly.map((item) => item.id),
        new Date(now()),
      );
      log.info("following important", { items: items.length, held, delivered: true });
    },
  });

  /**
   * Triage of the inbox: every waiting event gets important, digest (it can
   * wait for the brief) or ignore, and the kept ones are stored. Each owner's
   * events are triaged apart, with that person's follows, what they were told
   * and their time zone.
   */
  const triageInbox = async () => {
    const byOwner = new Map<ConciergeOwner, InboxRow[]>();
    for (const row of deps.items.waiting(MAX_ROWS_PER_BATCH)) {
      byOwner.set(row.ownerKey, [...(byOwner.get(row.ownerKey) ?? []), row]);
    }
    try {
      await deps.items.expireBriefItems(new Date(now() - KEEP_ITEMS_MS));
      for (const [owner, rows] of byOwner) await triageFor(owner, rows);
    } finally {
      await delivery.deliver();
    }
  };

  const triageFor = async (owner: ConciergeOwner, rows: InboxRow[]) => {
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
    const { follows } = stored;
    const offered = await deps.items.recentImportant(
      new Date(now() - RECENTLY_TOLD_MS),
      RECENTLY_TOLD_MAX,
      owner,
    );
    // One that waits for the brief is not told yet, so it must not hide a new event.
    const marked = await deps.items.marked(
      owner,
      offered.map((item) => item.eventId),
    );
    const told = offered.filter(
      (item) => marked.has(item.eventId) || settingOf(follows, item)?.now !== false,
    );
    const timezone = await timezoneOf(owner, stored);
    // One line of settings for each source and target the events came from.
    const behind = new Map(events.map((e) => [`${e.source}:${e.target}`, e]));
    const input: TriageInput = {
      // Triage judges the event, never whose follow it came through.
      events: events.map(({ owner: _owner, ...event }) => event),
      accounts: [...new Map(events.map((e) => [e.source, e.account])).entries()].map(
        ([source, account]) => ({ source, account }),
      ),
      follows: [...behind.values()].flatMap(({ source, target }) => {
        const setting = settingOfItem(follows, owner, { source, target });
        return setting
          ? [{ source, target, options: setting.guidance ?? [], preference: setting.preference }]
          : [];
      }),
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
      log.warn("triage failed; its events wait for the brief", {
        events: events.length,
        error: result.error,
      });
    const byId = new Map(events.map((e) => [e.id, e]));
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
      // A follow left out of the brief has nowhere to put what is not important.
      const setting = settingOfItem(follows, owner, event);
      if (decision.decision === "digest" && !decision.uncertain && setting?.digest === false) {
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
        decision: decision.uncertain && setting?.digest === false ? "important" : decision.decision,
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
        chatId: setting ? setting.chat : storedChatId(mainChatIdOf(owner)),
        ownerKey: owner,
      });
    }
    const added = deps.items.settle(
      rows,
      kept,
      new Date(now()),
      new Map(result.decisions.map(({ id, decision }) => [id, decision])),
    );
    // Important items told only in the brief wait for it.
    const briefOnly = added
      .filter((item) => item.decision === "important" && settingOf(follows, item)?.now === false)
      .map((item) => item.id);
    if (briefOnly.length > 0) await deps.items.markOffered(briefOnly, new Date(now()));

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

  const setRules: Following["setRules"] = async (change, owner = GUARDIAN_OWNER) => {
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
    // A quiet window that ended or went away frees what it held.
    if (change.quietHours !== undefined) void outsideAction(() => delivery.deliver());
    return next;
  };

  const setTimezone: Following["setTimezone"] = async (owner, timezone) => {
    if (owner === GUARDIAN_OWNER) return;
    const stored = await readStored();
    if (stored.people?.[owner]?.timezone === timezone) return;
    await writeStored({
      ...stored,
      people: { ...stored.people, [owner]: { ...stored.people?.[owner], timezone } },
    });
    // A visitor's briefs and scheduled tasks run at their own local times.
    await deps.timezoneMoved?.(owner, timezone);
  };

  const moveToMainChat = async (chatId: string, to: string | null = null, archived = false) => {
    const stored = await readStored();
    const moving = everySetting(stored).filter(([, setting]) => setting.chat === chatId);
    if (moving.length > 0) {
      await writeStored(
        withSettings(stored, (setting) =>
          setting.chat === chatId
            ? { ...setting, chat: to, ...(archived ? { movedFrom: chatId } : {}) }
            : setting,
        ),
      );
    }
    await deps.items.moveToMainChat(chatId, to);
    // An ended one moves for what it is owed, and is no follow to speak of.
    return moving.filter(([, setting]) => !setting.ended).length;
  };

  const restoreToChat: Following["restoreToChat"] = async (chatId, mainChat, owner, moveBack) => {
    const stored = await readStored();
    let marked = 0;
    let moved = 0;
    const next = withSettings(stored, (setting, person) => {
      if (setting.movedFrom !== chatId || person !== owner) return setting;
      marked += 1;
      const { movedFrom: _, ...unmarked } = setting;
      if (!moveBack || setting.chat !== mainChat) return unmarked;
      if (!setting.ended) moved += 1;
      return { ...unmarked, chat: chatId };
    });
    if (marked > 0) await writeStored(next);
    return moved;
  };

  const registered = new Map<string, string>();
  /** Whether `person` gets what comes from `target` at `source`. */
  const hears = (
    follows: FollowSettings,
    person: ConciergeOwner,
    item: { source: string; target: string },
  ): boolean => {
    // What core itself sends is the guardian's, whoever else has a setting by that name.
    if (registered.has(item.source) && person !== GUARDIAN_OWNER) return false;
    const setting = settingOfItem(follows, person, item);
    return setting !== undefined && !setting.off && !setting.ended;
  };
  const followed: Following["followed"] = async (source, target) => {
    const { follows } = await readStored();
    return Object.keys(follows).some((person) => hears(follows, person, { source, target }));
  };
  const send: Following["send"] = async (source, items, owner) => {
    const { follows } = await readStored();
    // Before the items are looked up, so one forgotten by now counts as new.
    deps.items.forgetTriaged(new Date(now() - KEEP_TRIAGED_MS));
    let received = 0;
    for (const person of owner ? [owner] : Object.keys(follows)) {
      for (const item of items) {
        const target = item.target ?? "";
        if (!hears(follows, person, { source, target })) continue;
        const event: FollowEvent = {
          id: item.id,
          ...(item.recordKey ? { recordKey: item.recordKey } : {}),
          source,
          kind: item.kind,
          target,
          account: item.account ?? target,
          ...(item.from ? { actor: item.from } : {}),
          ...(item.title ? { subject: item.title } : {}),
          ...(item.url ? { url: item.url } : {}),
          ...(item.summary ? { excerpt: item.summary } : {}),
          byYou: item.byYou === true,
          addressedTo: addressedToOf(item.addressedTo),
          labels: cleanLabels(item.labels),
          at: now(),
          owner: person,
        };
        if (deps.items.receive(person, event.id, { ...event }, new Date(event.at))) received += 1;
      }
    }
    // Also for nothing new: what an earlier send kept may still wait.
    outsideAction(() => batcher.arm());
    return received;
  };

  const register: Following["register"] = async (source, label) => {
    registered.set(source, label);
    await store.exclusive(async () => {
      const stored = await readStored();
      const mine = stored.follows[GUARDIAN_OWNER];
      const was = mine?.[source]?.ended ? undefined : mine?.[source];
      if (was && !was.digest) return;
      // No brief reads what such a source sends, so its alerts are all it has.
      // An older version could leave them to the brief alone: that told nothing,
      // so it is off now, and what is still held of it is told to no one.
      const briefOnly = was?.now === false;
      if (briefOnly) {
        const held = deps.items
          .waiting(Number.MAX_SAFE_INTEGER)
          .filter((row) => row.ownerKey === GUARDIAN_OWNER && row.event.source === source);
        deps.items.settle(held, [], new Date(now()));
        const owed = (await deps.items.owedToConcierge()).filter(
          (item) => item.ownerKey === GUARDIAN_OWNER && item.source === source,
        );
        await deps.items.markOffered(
          owed.map((item) => item.id),
          new Date(now()),
        );
      }
      const setting: FollowSetting = {
        ...(was ?? { preference: null, chat: null, createdAt: now() }),
        now: true,
        digest: false,
        ...(briefOnly ? { off: true as const } : {}),
      };
      await writeStored({
        ...stored,
        follows: { ...stored.follows, [GUARDIAN_OWNER]: { ...mine, [source]: setting } },
      });
    });
  };

  // Items and important ones owed from before a restart.
  batcher.resumeIn(BOOT_DELIVERY_DELAY_MS);
  delivery.deliverIn(BOOT_DELIVERY_DELAY_MS);

  return {
    send,
    followed,
    register,
    registered,
    store,
    rules: async (owner = GUARDIAN_OWNER) => rulesOf(await readStored(), owner),
    setRules: (change, owner) => store.exclusive(() => setRules(change, owner)),
    timezone: (owner) => timezoneOf(owner),
    setTimezone: (owner, timezone) => store.exclusive(() => setTimezone(owner, timezone)),
    quietUntil,
    moveToMainChat: (chatId, to, archived) =>
      store.exclusive(() => moveToMainChat(chatId, to, archived)),
    restoreToChat: (chatId, mainChat, owner, moveBack) =>
      store.exclusive(() => restoreToChat(chatId, mainChat, owner, moveBack)),
    stop() {
      stopped = true;
      batcher.stop();
      delivery.stop();
    },
  };
}
