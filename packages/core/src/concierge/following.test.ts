import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ConciergeWatchCapability } from "@rome/api-types/concierge";
import type { Action } from "../apps/actions/types.js";
import type { AgentRunnerInterface } from "../core/types.js";
import { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import { conciergeFollowInbox } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import type { Routine } from "../routines/types.js";
import { type FollowingDeps, type FollowItem, startFollowing } from "./following.js";
import { FOLLOW_SETTINGS_KEY, type FollowSetting, type FollowSettings } from "./follow-settings.js";
import {
  type ConciergeFollowing,
  startServiceFollows,
  validateRulesChange,
} from "./service-follows.js";
import type { ConnectionView } from "../api/routes/connections.js";
import { GUARDIAN_OWNER } from "../webchat/owner.js";
import { mainChatIdOf } from "./main-chat.js";
import type { ConciergeService, DigestTaskNotes } from "./service.js";
import type { Handler } from "../events/deliveries.js";
import type { Event, EventData } from "../events/events.js";
import { type MailCollectorDeps, startMailCollector } from "../source-records/collector.js";
import {
  createWatchSources,
  startSourceRestore,
  type ProviderSources,
  type WatchSource,
} from "./watch-sources.js";

const DAY = 24 * 60 * 60_000;

const repoTrigger = (type: string) => ({
  eventName: `provider:event:github.${type}`,
  filter: [{ field: "repository.full_name", equals: "{target}" }],
});

/** A Composio service as the connector lists it. */
const composio = (
  service: string,
  label: string,
  working: boolean,
  glyph: string | null = service,
) => ({
  service,
  label,
  ...(glyph === null ? {} : { glyph }),
  state: working ? ("working" as const) : null,
  connect: working
    ? null
    : {
        kind: "composio" as const,
        method: "POST" as const,
        path: "/api/apps/connector/connectors",
        body: { provider: service },
      },
});

/** Rome's connections as `GET /connections` lists them, trimmed to what the merge reads. */
const connectionViews = (): ConnectionView[] =>
  [
    {
      id: "c1",
      connectionKind: "github",
      label: "github",
      kindLabel: "GitHub",
      state: "working",
      display: { github: { displayName: null, handle: "octo-me", email: null, avatarUrl: null } },
      account: null,
      connect: { url: "https://cloud/oauth/github", available: true, unavailableReason: null },
      capabilities: {
        chat: { state: "unsupported" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
    },
    {
      id: null,
      connectionKind: "telegram_user",
      label: "telegram_user",
      kindLabel: "Telegram",
      state: null,
      display: {},
      account: null,
      connect: null,
      capabilities: {
        chat: { state: "needs-auth", missingGrants: ["telegram"] },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
    },
  ] as unknown as ConnectionView[];

/** What the connector's `sources` answers, trimmed to what the tests need. */
const sources = (
  gmailStatus: WatchSource["status"] = "ready",
  undelivered?: WatchSource["undelivered"],
): ProviderSources => ({
  services: [
    composio("gmail", "Gmail", gmailStatus !== "not_connected"),
    composio("notion", "Notion", true),
  ],
  watch: [
    {
      service: "github",
      label: "GitHub",
      status: "ready",
      account: "octo-me",
      target: { format: "A repository as owner/name", example: "rome-os/rome" },
      kinds: [
        {
          kind: "review_requested",
          label: "Review requests",
          default: true,
          triggers: [repoTrigger("pull_request")],
        },
        {
          kind: "your_pr_closed",
          label: "Pull requests merged or closed",
          default: true,
          triggers: [repoTrigger("pull_request")],
        },
        {
          kind: "your_ci_failed",
          label: "Failed CI runs",
          default: true,
          triggers: [repoTrigger("workflow_run")],
        },
        {
          kind: "new_pr_or_issue",
          label: "New PRs and issues",
          default: false,
          requires: { option: "scope", value: "whole_repo" },
          triggers: [repoTrigger("issues"), repoTrigger("pull_request")],
        },
      ],
      options: [
        {
          key: "scope",
          label: "What to hear about",
          type: "enum",
          values: [
            { value: "about_me", label: "Only what concerns me" },
            { value: "whole_repo", label: "Also the whole repository" },
          ],
          default: "about_me",
        },
        {
          key: "ignorePeople",
          label: "Ignore these people",
          type: "list",
          default: [],
        },
      ],
    },
    {
      service: "gmail",
      label: "Gmail",
      status: gmailStatus,
      ...(gmailStatus === "ready"
        ? { account: "me@example.com" }
        : { statusReason: "Gmail is not connected." }),
      ...(undelivered ? { undelivered } : {}),
      target: null,
      kinds: [
        {
          kind: "new_mail",
          label: "New mail from people",
          default: true,
          triggers: [{ eventName: "provider:event:gmail.gmail_new_gmail_message" }],
        },
      ],
      options: [
        {
          key: "recipients",
          label: "Mail sent to",
          type: "enum",
          values: [
            { value: "to_and_cc", label: "Me, or with me in cc" },
            { value: "to", label: "Me directly" },
          ],
          default: "to_and_cc",
        },
      ],
    },
  ],
});

function setup(
  options: {
    refuse?: string;
    /** The source whose subscription check `refuse` fails; GitHub when not named. */
    refuseSource?: string;
    gmailStatus?: WatchSource["status"];
    /** The Gmail kinds the connector says are not delivered. */
    gmailUndelivered?: WatchSource["undelivered"];
    /** The connectors a second provider app lists. */
    second?: ProviderSources;
    /** Triage's decision per event id; important when not named. */
    triage?: Record<string, "important" | "digest" | "ignore">;
    triageLine?: string;
    triageUncertain?: string[];
    triageMissing?: string[];
    triageFails?: boolean;
    catalog?: ProviderSources;
    /** What the connector answers now, read at each call: a test may change it. */
    catalogRef?: { current: ProviderSources };
    /** Holds every read of the sources until it settles, as a slow provider does. */
    sourcesHeld?: Promise<void>;
    /** While on, the connector cannot answer a read of its sources. */
    sourcesFail?: { on: boolean };
    /** While on, making a routine fails. */
    routineCreateFails?: { on: boolean };
    /** The guardian's language setting. */
    language?: string;
    collectMail?: MailCollectorDeps["store"];
    firstParty?: boolean;
    /** The run before a restart, stopped with `crash`: this one starts on its database, settings and routines. */
    after?: { testDb: TestDb; settings: Map<string, unknown>; routines: Map<string, Routine> };
    /** Holds every triage run until it settles. */
    triageHeld?: Promise<void>;
  } = {},
) {
  /** The Concierge chats that exist and are not archived; "calendar" is a topic chat. */
  const liveChats = new Map([
    ["concierge", { id: "concierge", name: "Concierge", main: true }],
    ["calendar", { id: "calendar", name: "Calendar", main: false }],
  ]);
  /** Each visitor's Concierge chat and its owner; any other chat is the guardian's. */
  const chatOwners = new Map<string, string>();
  /** The task notes each chat's digest would list, until a digest that lists them runs to its end. */
  const taskNotes = new Map<string, DigestTaskNotes>();
  /** The chat whose turn calls the follow actions. */
  const calling = { chat: null as string | null };
  /** Chats on a connection where the Concierge answers, such as a Discord channel. */
  const connectionChats = new Map<
    string,
    { id: string; channel: string; threadId: string; name: string }
  >();
  /** The chat each Concierge turn ran in, in order. */
  const turnChats: string[] = [];
  const routines = options.after?.routines ?? new Map<string, Routine>();
  /** Who each routine was created to act for, by routine key. */
  const creators = new Map<string | undefined, unknown>();
  const active = new Set<string>();
  const settings = options.after?.settings ?? new Map<string, unknown>();
  const actions: Action[] = [];
  const calls: [string, Record<string, unknown>][] = [];
  /** The actions run that may wait for a worker. */
  const queued: string[] = [];
  /** The consumers registered for acknowledged deliveries, and the ones asked again. */
  const topics = new Set<string>();
  const consumers: Handler[] = [];
  const kicks: string[] = [];
  const omitted: [string, string[]][] = [];
  const turns: string[] = [];
  /** While on, every Concierge turn fails to run to its end. */
  const turnFails = { on: false };
  /** The chats whose turns fail to run to their end, or throw. */
  const failingChats = { ends: new Set<string>(), throws: new Set<string>() };
  const inputLabels: (string | undefined)[] = [];
  const inputSources: unknown[] = [];
  const pushLevels: (string | undefined)[] = [];
  const triaged: string[][] = [];
  const prompts: string[] = [];
  /** What Rome wrote into a chat itself, outside any turn. */
  const said: [string, unknown][] = [];
  const testDb = options.after?.testDb ?? createTestDb();
  const items = new ConciergeFollowItemsRepository(testDb.db);
  const agentRunner: AgentRunnerInterface = {
    run: (params) =>
      (async function* () {
        const ids = [...params.prompt.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1] as string);
        triaged.push(ids);
        prompts.push(params.prompt);
        await options.triageHeld;
        if (options.triageFails) throw new Error("triage offline");
        yield {
          type: "result",
          content: JSON.stringify({
            items: ids
              .filter((id) => !options.triageMissing?.includes(id))
              .map((id) => ({
                id,
                decision: options.triage?.[id] ?? "important",
                reason: "because",
                uncertain: options.triageUncertain?.includes(id) ?? false,
                line: options.triageLine ?? `line for ${id}`,
              })),
          }),
        } as never;
      })(),
  };
  let following: ConciergeFollowing | null = null;
  let nextId = 0;
  const failedReads = new Set<string>();
  const movedZones: Array<[string, string]> = [];
  const settingsStore = {
    get: (async (key: string) => settings.get(key) ?? null) as FollowingDeps["settings"]["get"],
    set: async (key: string, value: unknown) => void settings.set(key, value),
  };
  const watchSources = createWatchSources({
    providers: () => [
      {
        appId: "connector",
        firstParty: options.firstParty ?? true,
        actions: {
          sources: "connector:connector_watch_sources",
          ensure: "connector:connector_watch_ensure",
          normalize: "connector:connector_watch_normalize",
          release: "connector:connector_watch_release",
        },
      },
      ...(options.second
        ? [
            {
              appId: "second",
              actions: {
                sources: "second:list",
                ensure: "second:ensure",
                normalize: "second:normalize",
                release: "second:release",
              },
            },
          ]
        : []),
    ],
    runAction: async (qualified, args, runOptions) => {
      if (runOptions?.omitFromRecord) omitted.push([qualified, [...runOptions.omitFromRecord]]);
      if (runOptions?.whenWorkersBusy === "queue") queued.push(qualified);
      if (qualified === "second:list") {
        return { status: "ok", data: options.second ?? { services: [], watch: [] } };
      }
      const name = qualified.replace("connector:", "");
      calls.push([name, args]);
      if (name === "connector_watch_sources") {
        await options.sourcesHeld;
        if (options.sourcesFail?.on) return { status: "error", error: "workers busy" };
        return {
          status: "ok",
          data:
            options.catalogRef?.current ??
            options.catalog ??
            sources(options.gmailStatus, options.gmailUndelivered),
        };
      }
      if (name === "connector_watch_ensure") {
        return options.refuse && args.source === (options.refuseSource ?? "github")
          ? { status: "error", error: options.refuse }
          : { status: "ok", data: { subscription: args.dryRun ? "inactive" : "created" } };
      }
      if (name === "connector_watch_normalize") {
        const payload = args.payload as {
          keep?: boolean;
          id?: string;
          kind?: string;
          actor?: string;
          byYou?: boolean;
          addressedTo?: "direct" | "copy" | "other";
          failOnce?: boolean;
          /** What the connection answers instead of an event. */
          failWith?: string;
          /** What the connection's action throws instead of answering. */
          throwWith?: string;
        };
        if (payload.failWith) return { status: "error", error: payload.failWith };
        if (payload.throwWith) throw new Error(payload.throwWith);
        // A read the connector needed fails the first time it is tried.
        if (payload.failOnce && payload.id && !failedReads.has(payload.id)) {
          failedReads.add(payload.id);
          throw new Error("Outlook answered 503");
        }
        return payload.keep
          ? {
              status: "ok",
              data: {
                keep: true,
                event: {
                  id: payload.id ?? "github:acme/widgets:pr:7",
                  source: "github",
                  kind: payload.kind ?? "review_requested",
                  actor: payload.actor ?? "alice",
                  subject: "Fix it",
                  url: `https://github.com/acme/widgets/pull/${payload.id ?? "7"}`,
                  byYou: payload.byYou ?? false,
                  addressedTo: payload.addressedTo ?? "direct",
                  labels: ["pull-request", "review-requested", "Bad Label!"],
                },
              },
            }
          : { status: "ok", data: { keep: false, reason: "spam or trash" } };
      }
      return { status: "ok", data: { released: false } };
    },
  });
  const collector = options.collectMail
    ? startMailCollector({
        sources: watchSources,
        subscriptions: {
          add: (topic: string) => void topics.add(topic),
          register: (consumer: Handler) => void consumers.push(consumer),
          retryNow: () => void kicks.push("core:mail"),
        },
        topics: [],
        settings: settingsStore,
        store: options.collectMail,
        hand: (...mail) => serviceFollows.receive(...mail),
      })
    : undefined;
  const deps: FollowingDeps = {
    timezoneMoved: async (owner, timezone) => void movedZones.push([owner, timezone]),
    routines: {
      create: async (data) => {
        if (options.routineCreateFails?.on) throw new Error("routine store unavailable");
        const id = `r${nextId++}`;
        const { createdBy, ...stored } = data;
        creators.set(data.key, createdBy);
        routines.set(id, { ...stored, id, enabled: data.enabled ?? true, createdAt: new Date() });
        return id;
      },
      findByKey: async (key) => [...routines.values()].find((r) => r.key === key) ?? null,
      findById: (async (id: string) => {
        const r = routines.get(id);
        return r
          ? { ...r, key: r.key ?? null, managedBy: null, lastFiredAt: null, nextRunAt: null }
          : null;
      }) as unknown as FollowingDeps["routines"]["findById"],
      listRoutines: async () => [...routines.values()],
      deleteIfNoActiveRuns: async (id) => {
        routines.delete(id);
        return { status: "deleted", name: id };
      },
      update: async (id, data) => {
        const r = routines.get(id);
        if (r) routines.set(id, { ...r, ...data } as Routine);
      },
    },
    routineEngine: {
      activate: async (routine) => void active.add(routine.id),
      deactivate: async (id) => void active.delete(id),
    },
    actions: { register: (action) => void actions.push(action) },
    settings: settingsStore,
    items,
    agentRunner,
  };
  const ownerOfChat = async (id: string | null | undefined) =>
    (id && chatOwners.get(id)) || GUARDIAN_OWNER;
  const service = {
    findChatId: async (owner = GUARDIAN_OWNER) => mainChatIdOf(owner),
    ownerOfChat,
    conciergeChat: async (id: string) => liveChats.get(id) ?? null,
    connectionChat: async (id: string) => connectionChats.get(id) ?? null,
    deliveryChat: async (id: string | null | undefined, owner?: string) =>
      id && (liveChats.has(id) || connectionChats.has(id))
        ? id
        : mainChatIdOf(owner ?? (await ownerOfChat(id))),
    runSystemTurn: async (
      chatId: string,
      prompt: string,
      turnOptions?: { inputLabel?: string; pushLevel?: string; inputSource?: unknown },
    ) => {
      turnChats.push(chatId);
      turns.push(prompt);
      inputLabels.push(turnOptions?.inputLabel);
      inputSources.push(turnOptions?.inputSource);
      pushLevels.push(turnOptions?.pushLevel);
      if (failingChats.throws.has(chatId)) throw new Error("the session crashed");
      return !turnFails.on && !failingChats.ends.has(chatId);
    },
    attachFollowing: (attached: ConciergeFollowing | null) => (following = attached),
    listChats: async (owner = GUARDIAN_OWNER) =>
      [...liveChats.values()].filter(
        (chat) => (chatOwners.get(chat.id) ?? GUARDIAN_OWNER) === owner,
      ),
    digestTaskNotes: async (chatId: string) =>
      taskNotes.get(chatId) ?? { text: "", passive: [], noResponse: [], unstarted: [] },
    markTaskNotesListed: async (notes: DigestTaskNotes) => {
      for (const [chatId, held] of taskNotes) if (held === notes) taskNotes.delete(chatId);
    },
    language: async () => options.language ?? null,
    sayAsRome: async (chatId: string, part: unknown) => {
      said.push([chatId, part]);
      return `said-${said.length}`;
    },
  } as unknown as ConciergeService;
  const core = startFollowing(service, deps);
  const serviceFollows = startServiceFollows(service, core, {
    ...deps,
    sources: watchSources,
    collects: collector?.collects,
    connections: async () => connectionViews(),
    callingChat: () => calling.chat,
  });
  const sourceRestore = startSourceRestore(watchSources, [
    ...(collector ? [collector.restore] : []),
    serviceFollows.reconcile,
  ]);
  const stop = () => {
    sourceRestore.stop();
    core.stop();
  };
  const action = (name: string) => actions.find((a) => a.config.name === name)!;
  return {
    service,
    movedZones,
    core,
    routines,
    creators,
    active,
    calls,
    queued,
    topics,
    consumers,
    kicks,
    settings,
    action,
    turns,
    turnFails,
    failingChats,
    inputLabels,
    inputSources,
    pushLevels,
    triaged,
    prompts,
    omitted,
    items,
    liveChats,
    connectionChats,
    chatOwners,
    taskNotes,
    calling,
    turnChats,
    said,
    following: () => following!,
    /** What runs after boot, every six hours and when a connection changes. */
    restore: sourceRestore.restore,
    testDb,
    /** Stops as a killed process does: its timers go, and what is on disk stays. */
    crash: stop,
    stop: () => {
      stop();
      testDb.close();
    },
  };
}

/** The watch capability of one service in the list. */
const watchIn = (
  list: { connectors: { service: string; capabilities: { watch: unknown } }[] },
  service: string,
) =>
  list.connectors.find((c) => c.service === service)?.capabilities.watch as
    | ConciergeWatchCapability
    | undefined;

/** The guardian's stored follows. */
const guardianFollows = (s: ReturnType<typeof setup>) =>
  Object.entries(
    (s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings | undefined)?.guardian ?? {},
  ).map(([key, setting]) => ({
    source: key.split(":")[0]!,
    account: setting.service?.account,
    ...setting,
  }));

/** The keys of the follow routines (the digest routines aside). */
const keys = (s: ReturnType<typeof setup>) =>
  [...s.routines.values()]
    .map((r) => r.key)
    .filter((key) => !key?.startsWith("concierge-digest:"))
    .sort();

describe("routine names", () => {
  it("names the digest and follow routines without the Concierge", async () => {
    const s = setup({});
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const names = [...s.routines.values()].map((r) => r.name).sort();
    expect(names).toEqual([
      "Digest at 09:00",
      "Digest at 18:00",
      "Follow acme/widgets (GitHub)",
      "Follow acme/widgets (GitHub)",
    ]);
  });
});

describe("following_list", () => {
  it("merges two providers, the first winning a shared service", async () => {
    const s = setup({
      second: {
        services: [
          composio("gmail", "Other Gmail", true),
          composio("linear", "Linear", true),
          composio("telegram_user", "Telegram (Composio)", true, null),
        ],
        watch: [],
      },
    });
    const { connectors } = await s.following().list();
    // Telegram the toolkit is listed beside Telegram the channel. A connection
    // is named by its kind's display label (its own label is the kind id), and
    // each service's mark id comes from its source: a brand for Rome's own
    // connections, the provider's glyph for the rest, none when it names none.
    expect(connectors.map((c) => [c.service, c.label, c.icon])).toEqual([
      ["github", "GitHub", "brand:github"],
      ["gmail", "Gmail", "glyph:gmail"],
      ["telegram_user", "Telegram", "brand:telegram_user"],
      ["notion", "Notion", "glyph:notion"],
      ["linear", "Linear", "glyph:linear"],
      ["telegram_user", "Telegram (Composio)", null],
    ]);
    // Each mark's PNG, where this instance has one; a dark one where it differs.
    const github = connectors.find((c) => c.service === "github");
    expect(github?.iconUrl).toMatch(/^\/service-icons\/brand-github\.png\?v=[0-9a-f]{12}$/);
    expect(github?.iconDarkUrl).toMatch(
      /^\/service-icons\/brand-github-dark\.png\?v=[0-9a-f]{12}$/,
    );
    expect(connectors.at(-1)?.iconUrl).toBeNull();
  });

  it("lists the connected toolkits as read last, keeping them through a read that fails", async () => {
    const sourcesFail = { on: false };
    const s = setup({ sourcesFail });
    // Before any read, the header says the toolkits are not read yet.
    expect(s.following().connectedServices?.()).toBeNull();
    await s.following().list();
    const services = () =>
      s
        .following()
        .connectedServices?.()
        ?.map((each) => each.service);
    expect(services()).toEqual(["gmail", "notion"]);
    sourcesFail.on = true;
    const failed = await s.following().list();
    expect(services()).toEqual(["gmail", "notion"]);
    // A read that failed confirms no toolkit, which a connect relies on.
    expect(
      failed.connectors.filter((entry) => entry.origin === "composio" && entry.state === "working"),
    ).toEqual([]);
  });

  it("returns every source with status, offer and follows, and the rules, in one structure", async () => {
    const s = setup({ gmailStatus: "not_connected" });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const list = await s.following().list();
    expect(list.rules).toEqual({ digestTimes: ["09:00", "18:00"], quietHours: null });
    // Every service, unfiltered, watchable first, in the connection model's words.
    expect(
      list.connectors.map((x) => [x.service, x.origin, x.state, x.capabilities.watch.state]),
    ).toEqual([
      ["github", "connection", "working", "unlocked"],
      ["gmail", "composio", null, "needs-auth"],
      ["telegram_user", "connection", null, "unsupported"],
      ["notion", "composio", "working", "unsupported"],
    ]);
    const [github, gmail, telegram, notion] = list.connectors;
    expect(github?.account).toBe("octo-me");
    expect(github?.connect).toBeNull();
    expect(gmail?.connect).toMatchObject({ kind: "composio", body: { provider: "gmail" } });
    // A Rome connection names where a client starts its setup.
    expect(telegram?.connect).toEqual({
      kind: "dashboard",
      start: "/api/connections/telegram_user/start",
    });
    // Chat and act come from the connection as `GET /connections` reads it.
    expect(telegram?.capabilities.chat).toEqual({
      state: "needs-auth",
      missingGrants: ["telegram"],
    });
    expect(notion?.capabilities.act).toEqual({ state: "unlocked" });
    expect(gmail?.capabilities.act).toEqual({ state: "needs-auth", missingGrants: [] });
    // The raw events behind each kind stay between core and the connector.
    expect(watchIn(list, "github")?.kinds?.[0]).toEqual({
      kind: "review_requested",
      label: "Review requests",
      default: true,
    });
    expect(watchIn(list, "github")?.follows).toEqual([
      {
        target: "acme/widgets",
        state: "active",
        kinds: [
          { kind: "review_requested", on: true },
          { kind: "your_pr_closed", on: true },
          { kind: "your_ci_failed", on: true },
          { kind: "new_pr_or_issue", on: false },
        ],
        options: { scope: "about_me", ignorePeople: [] },
        preference: null,
        delivery: { now: true, digest: true },
        chat: { id: "concierge", name: "Concierge", main: true },
      },
    ]);
  });
});

describe("follow", () => {
  it("checks first, then subscribes, and keeps one live routine per raw event of the kinds on", async () => {
    const s = setup();
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      options: { ignorePeople: ["dependabot"] },
      preference: "Only PRs that touch the billing code matter.",
    });
    const ensures = s.calls.filter(([name]) => name === "connector_watch_ensure");
    expect(ensures.map(([, args]) => args.dryRun)).toEqual([true, false]);
    expect(keys(s)).toEqual([
      "concierge-follow:github:acme/widgets:provider:event:github.pull_request",
      "concierge-follow:github:acme/widgets:provider:event:github.workflow_run",
    ]);
    const routine = [...s.routines.values()][0]!;
    expect(routine.actionName).toBe("core:concierge_follow_event");
    expect(routine.trigger).toEqual({
      type: "event-bus",
      eventName: "provider:event:github.pull_request",
      filter: [{ field: "repository.full_name", equals: "acme/widgets" }],
    });
    // Two follow routines, beside the two digest routines.
    expect(s.active.size).toBe(4);
    const [follow] = watchIn(await s.following().list(), "github")!.follows!;
    expect(follow?.options.ignorePeople).toEqual(["dependabot"]);
    expect(follow?.preference).toBe("Only PRs that touch the billing code matter.");
  });

  it("follows a source only by its own name", async () => {
    const s = setup();
    await expect(
      s.following().follow({ source: "github_app", target: "acme/widgets" }),
    ).rejects.toThrow('Rome cannot follow "github_app"');
    s.stop();
  });

  it("turns on a kind that needs an option when the option is set, and its routines with it", async () => {
    const s = setup();
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      options: { scope: "whole_repo" },
    });
    expect(keys(s)).toContain("concierge-follow:github:acme/widgets:provider:event:github.issues");
    await s.following().configure({
      source: "github",
      target: "acme/widgets",
      options: { scope: "about_me" },
    });
    expect(keys(s)).not.toContain(
      "concierge-follow:github:acme/widgets:provider:event:github.issues",
    );
  });

  it("follows the connected mailbox with no target, and refuses another one", async () => {
    const s = setup();
    expect((await s.following().follow({ source: "gmail" })).target).toBe("me@example.com");
    await expect(
      s.following().follow({ source: "gmail", target: "boss@example.com" }),
    ).rejects.toThrow(/connected to Rome, me@example.com, not boss@example.com/);
  });

  it("says a follow whose kind on is not delivered is unavailable, with the kind and what to do", async () => {
    const reason = "Its trigger is missing. Ask me to follow it again to fix it.";
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail" });
    const followOf = async () => watchIn(await s.following().list(), "gmail")?.follows?.[0];
    expect(await followOf()).toMatchObject({ state: "active" });
    expect((await followOf())?.reason).toBeUndefined();

    options.gmailUndelivered = { kinds: ["new_mail"], reason };
    expect(await followOf()).toMatchObject({
      state: "unavailable",
      reason: `New mail from people: ${reason}`,
    });
    // Following again subscribes, so its answer is no longer held back by the old list.
    const again = await s.following().follow({ source: "gmail" });
    expect(again.state).toBe("active");
    expect(again.reason).toBeUndefined();
    // The task list that write starts reads it delivered too.
    expect((await s.following().followsIn!("concierge", GUARDIAN_OWNER))[0]?.state).toBe("active");

    // A source that is not ready says why itself; the follow adds nothing.
    options.gmailStatus = "error";
    const notReady = await followOf();
    expect(notReady?.state).toBe("unavailable");
    expect(notReady?.reason).toBeUndefined();
  });

  it("shows a follow delivered once a restore brings back its subscription, and tells the list", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail" });
    options.gmailUndelivered = { kinds: ["new_mail"], reason: "Its trigger is missing." };
    let told = 0;
    const stop = s.following().onChange!(() => told++);
    await s.restore();
    // The read said undelivered, the restore then subscribed it: the list ends active, and was told.
    expect((await s.following().followsIn!("concierge", GUARDIAN_OWNER))[0]?.state).toBe("active");
    await rs.waitFor(() => expect(told).toBeGreaterThan(0));
    stop();
    s.stop();
  });

  it("leaves a follow active when only a kind it has off is not delivered", async () => {
    const s = setup({ gmailUndelivered: { kinds: ["other_kind"], reason: "missing" } });
    const follow = await s.following().follow({ source: "gmail" });
    expect(follow.state).toBe("active");
    expect(follow.reason).toBeUndefined();
  });

  it("says what a source needs, and leaves nothing behind on a refusal", async () => {
    const s = setup({
      refuse: "GitHub refused the webhook on acme/widgets: admin access is required",
      gmailStatus: "not_connected",
    });
    await expect(s.following().follow({ source: "slack" })).rejects.toThrow(
      'Rome cannot follow "slack". Sources that can be followed: github, gmail.',
    );
    await expect(s.following().follow({ source: "github" })).rejects.toThrow(
      /owner\/name, for example rome-os\/rome/,
    );
    await expect(s.following().follow({ source: "gmail" })).rejects.toThrow(
      "Gmail cannot be followed now: Gmail is not connected.",
    );
    await expect(s.following().follow({ source: "notion" })).rejects.toThrow(
      /Rome cannot follow "notion"/,
    );
    await expect(
      s.following().follow({ source: "github", target: "acme/widgets" }),
    ).rejects.toThrow(/admin access is required/);
    expect(s.routines.size).toBe(0);
    expect(s.settings.get("conciergeFollowing")).toBeUndefined();
  });

  it("refuses unknown kinds and options, and bad values, naming what fits", async () => {
    const s = setup();
    await expect(
      s.following().follow({ source: "github", target: "acme/widgets", kinds: { pushes: true } }),
    ).rejects.toThrow(
      'github has no kind "pushes". Its kinds: review_requested, your_pr_closed, your_ci_failed, new_pr_or_issue.',
    );
    await expect(
      s.following().follow({ source: "gmail", options: { recipients: "bcc" } }),
    ).rejects.toThrow("recipients must be one of: to_and_cc, to");
    await expect(s.following().follow({ source: "gmail", options: { vip: [] } })).rejects.toThrow(
      'gmail has no option "vip". Its options: recipients.',
    );
  });
});

describe("configure and unfollow", () => {
  it("changes a kind, an option and the preference, and drops the routines a kind no longer needs", async () => {
    const s = setup();
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const updated = await s.following().configure({
      source: "github",
      target: "acme/widgets",
      kinds: { your_ci_failed: false },
      preference: "Skip docs PRs",
    });
    expect(updated?.kinds.find((k) => k.kind === "your_ci_failed")?.on).toBe(false);
    expect(updated?.preference).toBe("Skip docs PRs");
    expect(keys(s)).toEqual([
      "concierge-follow:github:acme/widgets:provider:event:github.pull_request",
    ]);
    expect(await s.following().configure({ source: "github", target: "acme/other" })).toBeNull();
  });

  it("changes the mailbox's option with no target", async () => {
    const s = setup();
    await s.following().follow({ source: "gmail" });
    const updated = await s.following().configure({
      source: "gmail",
      options: { recipients: "to" },
    });
    expect(updated?.options.recipients).toBe("to");
  });

  it("keeps both of two follows started at once", async () => {
    const s = setup();
    // Without taking turns, both read the setting before either writes it back.
    await Promise.all([
      s.following().follow({ source: "github", target: "acme/widgets" }),
      s.following().follow({ source: "github", target: "acme/gadgets" }),
      s.following().follow({ source: "gmail" }),
    ]);
    const list = await s.following().list();
    expect(
      watchIn(list, "github")
        ?.follows?.map((f) => f.target)
        .sort(),
    ).toEqual(["acme/gadgets", "acme/widgets"]);
    expect(watchIn(list, "gmail")?.follows?.map((f) => f.target)).toEqual(["me@example.com"]);
  });

  it("keeps a follow and a rules change made at once", async () => {
    const s = setup();
    await Promise.all([
      s.following().follow({ source: "github", target: "acme/widgets" }),
      s.following().setRules({ digestTimes: ["08:00"] }),
    ]);
    const list = await s.following().list();
    expect(list.rules.digestTimes).toEqual(["08:00"]);
    expect(watchIn(list, "github")?.follows?.map((f) => f.target)).toEqual(["acme/widgets"]);
  });

  it("unfollows: routines and the follow go, and the connector is told", async () => {
    const s = setup();
    await s.following().follow({ source: "gmail" });
    expect(await s.following().unfollow("gmail", "")).toEqual({ removed: true });
    expect(s.routines.size).toBe(0);
    expect(watchIn(await s.following().list(), "gmail")?.follows).toEqual([]);
    expect(s.calls.some(([name]) => name === "connector_watch_release")).toBe(true);
    expect(await s.following().unfollow("gmail", "")).toEqual({ removed: false });
  });

  it("keeps the rules with defaults, and refuses rules out of bounds", async () => {
    const s = setup();
    await s.following().setRules({ quietHours: { start: "22:00", end: "08:00" } });
    expect(await s.following().rules()).toEqual({
      digestTimes: ["09:00", "18:00"],
      quietHours: { start: "22:00", end: "08:00" },
    });
    expect(validateRulesChange({ digestTimes: ["18:30", "07:00", "07:00"] })).toEqual({
      digestTimes: ["07:00", "18:30"],
    });
    expect(() => validateRulesChange({ digestTimes: [] })).toThrow(/1 to 6/);
    expect(() => validateRulesChange({ digestTimes: ["7:00"] })).toThrow(/HH:mm/);
    // The old rate limit is no rule any more: it is ignored, not stored.
    expect(validateRulesChange({ maxTurnsPerHour: 4, minSpacingMinutes: 5 })).toEqual({});
  });
});

describe("the follow actions", () => {
  it("are explicit, so only an agent that lists them can call them", () => {
    const s = setup();
    for (const name of [
      "core:concierge_follow",
      "core:concierge_unfollow",
      "core:concierge_following_list",
      "core:concierge_following_configure",
      "core:concierge_follow_event",
      "core:concierge_digest",
    ]) {
      expect(s.action(name).config.visibility).toBe("explicit");
    }
  });

  it("follow and configure take the names the list gives, and answer errors as text", async () => {
    const s = setup();
    const follow = s.action("core:concierge_follow");
    expect(await follow.execute({ source: "slack" }, {} as never)).toMatchObject({
      status: "error",
      error: expect.stringContaining('Rome cannot follow "slack"'),
    });
    expect(
      await follow.execute(
        {
          source: "github",
          target: "acme/widgets",
          options: { ignorePeople: "dependabot, renovate" },
        },
        {} as never,
      ),
    ).toMatchObject({
      status: "ok",
      data: { options: { ignorePeople: ["dependabot", "renovate"] } },
    });
    const configure = s.action("core:concierge_following_configure");
    expect(
      await configure.execute(
        {
          source: "github",
          target: "acme/widgets",
          kinds: { your_pr_closed: false },
          digestTimes: ["08:30"],
        },
        {} as never,
      ),
    ).toMatchObject({
      status: "ok",
      data: { rules: { digestTimes: ["08:30"] }, follow: { target: "acme/widgets" } },
    });
    expect(await configure.execute({}, {} as never)).toMatchObject({ status: "error" });
  });

  it("the event action reads the event through the connector and queues it", async () => {
    const s = setup();
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      options: { ignorePeople: ["bob"] },
    });
    const event = s.action("core:concierge_follow_event");
    const run = (keep: boolean) =>
      event.execute(
        {
          source: "github",
          target: "acme/widgets",
          eventName: "provider:event:github.pull_request",
          __triggerPayload: { keep },
        },
        {} as never,
      );
    expect(await run(false)).toEqual({ status: "ok", data: { ignored: "spam or trash" } });
    expect(await run(true)).toEqual({ status: "ok", data: { queued: "review_requested" } });
    expect(await run(true)).toEqual({ status: "ok", data: { ignored: "already received" } });
    const normalize = s.calls.find(([name]) => name === "connector_watch_normalize")!;
    // The options are no filter in code: the connector gets the kinds alone.
    expect(normalize[1]).toMatchObject({
      account: "octo-me",
      kinds: ["review_requested", "your_pr_closed", "your_ci_failed"],
    });
    expect(normalize[1]).not.toHaveProperty("options");
    expect(
      await event.execute(
        { source: "github", target: "acme/other", eventName: "x", __triggerPayload: {} },
        {} as never,
      ),
    ).toEqual({ status: "ok", data: { ignored: "not followed" } });
    s.stop();
  });
});

describe("payloads in records", () => {
  it("keeps no trigger payload in follow runs, and leaves the event out of normalize's record", async () => {
    const s = setup();
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const follows = [...s.routines.values()].filter((r) => r.key?.startsWith("concierge-follow:"));
    expect(follows.length).toBeGreaterThan(0);
    expect(follows.every((r) => r.keepTriggerPayload === false)).toBe(true);
    await s.action("core:concierge_follow_event").execute(
      {
        source: "github",
        target: "acme/widgets",
        eventName: "provider:event:github.pull_request",
        __triggerPayload: { keep: true },
      },
      {} as never,
    );
    expect(s.omitted).toEqual([["connector:connector_watch_normalize", ["payload"]]]);
    s.stop();
  });

  it("turns it off at a restore for follow routines made before, and leaves other routines alone", async () => {
    const s = setup();
    await s.following().follow({ source: "gmail" });
    const follow = [...s.routines.values()].find((r) => r.key?.startsWith("concierge-follow:"))!;
    s.routines.set(follow.id, { ...follow, keepTriggerPayload: undefined });
    s.routines.set("other", {
      id: "other",
      name: "someone else's",
      key: "briefing-1",
      enabled: true,
      trigger: { type: "event-bus", eventName: "x" },
      actionName: "noop",
      args: {},
      createdAt: new Date(),
    });
    await s.restore();
    expect(s.routines.get(follow.id)?.keepTriggerPayload).toBe(false);
    expect(s.routines.get("other")?.keepTriggerPayload).toBeUndefined();
    s.stop();
  });
});

describe("the follow pipeline", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  const fire = (
    s: ReturnType<typeof setup>,
    id: string,
    more: {
      kind?: string;
      actor?: string;
      byYou?: boolean;
      addressedTo?: "direct" | "copy" | "other";
    } = {},
  ) =>
    s.action("core:concierge_follow_event").execute(
      {
        source: "github",
        target: "acme/widgets",
        eventName: "provider:event:github.pull_request",
        __triggerPayload: { keep: true, id, ...more },
      },
      {} as never,
    );

  it("lets a failed read reach the routine, and delivers the event its retry reads", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const run = () =>
      s.action("core:concierge_follow_event").execute(
        {
          source: "github",
          target: "acme/widgets",
          eventName: "provider:event:github.pull_request",
          __triggerPayload: { keep: true, id: "e1", failOnce: true },
        },
        {} as never,
      );
    // The failure is thrown, not answered, so the routine engine retries the run.
    await expect(run()).rejects.toThrow("503");
    expect(await run()).toEqual({ status: "ok", data: { queued: "review_requested" } });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["e1"]]);
    expect(s.turns[0]).toContain("line for e1");
    s.stop();
  });

  it("batches for five minutes, triages, tells important items and stores digest ones", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest", e3: "ignore" } });
    await s
      .following()
      .follow({ source: "github", target: "acme/widgets", preference: "Billing only" });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(60_000);
    await fire(s, "e2");
    await fire(s, "e3");
    expect(s.triaged).toEqual([]);
    await rs.advanceTimersByTimeAsync(4 * 60_000);
    expect(s.triaged).toEqual([["e1", "e2", "e3"]]);
    // The Concierge gets only the triaged line of the important item.
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain('delivery="important"');
    // The Concierge is told the guardian's time, not left to read the clock's UTC.
    expect(s.turns[0]).toMatch(/ now="\w{3} \d\d\/\d\d\/\d{4} \d\d:\d\d \([^)]+\)">/);
    expect(s.turns[0]).toContain("line for e1");
    expect(s.turns[0]).not.toContain("e2");
    expect(await s.items.owedToConcierge()).toEqual([]);
    // The digest owes both kept items: the important one the Concierge had, and e2.
    expect((await s.items.owedToDigest()).map((i) => i.eventId)).toEqual(["e1", "e2"]);
    // A repeat of a stored event is not triaged again.
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toHaveLength(1);
    s.stop();
  });

  it("gives every item to the next digest, important ones first, and offers each once", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e3: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    for (const id of ["e1", "e2", "e3"]) await fire(s, id);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("line for e1");
    expect(s.turns[0]).toContain("line for e2");
    // The important ones are not offered again with the next batch.
    await fire(s, "e4");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns[1]).toContain("line for e4");
    expect(s.turns[1]).not.toContain("line for e1");

    const digest = await s.action("core:concierge_digest").execute({}, {} as never);
    expect(digest).toMatchObject({ status: "ok", data: { items: 4 } });
    const turn = s.turns.at(-1)!;
    expect(turn).toContain('delivery="digest"');
    // Every item, told or not, with the important ones first and marked.
    for (const id of ["e1", "e2", "e4"]) {
      expect(turn).toMatch(new RegExp(`important="true"[^>]*>line for ${id}<`));
    }
    expect(turn.indexOf("line for e4")).toBeLessThan(turn.indexOf("line for e3"));
    expect(turn).not.toMatch(/important="true"[^>]*>line for e3</);
    expect(await s.items.owedToDigest()).toEqual([]);
    s.stop();
  });

  it("triages a large batch in runs of 50 and omits nothing", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({ source: "github", target: "acme/widgets" });
    for (let i = 0; i < 120; i++) await fire(s, `e${i}`);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged.map((run) => run.length)).toEqual([50, 50, 20]);
    s.stop();
  });

  it("gives the triage the guardian's preference and options, and only clean labels", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      options: { ignorePeople: ["bob"] },
      preference: "Billing only",
    });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    const [prompt] = s.prompts;
    expect(prompt).toContain('"preference": "Billing only"');
    expect(prompt).toContain('"Ignore these people: bob"');
    expect(prompt).toContain('"account": "octo-me"');
    expect(prompt).toContain('"addressedTo": "direct"');
    expect(prompt).toContain('"review-requested"');
    expect(prompt).not.toContain("Bad Label");
    s.stop();
  });

  it("names kinds by their catalog labels, in triage, kept items and turns", async () => {
    rs.useFakeTimers();
    const catalog = sources();
    const github = catalog.watch[0]!;
    catalog.watch.unshift({
      ...github,
      service: "another-source",
      kinds: [{ ...github.kinds[1]!, label: "A different source's label" }],
    });
    const s = setup({ catalog, triageLine: "" });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    expect(await fire(s, "closed", { kind: "your_pr_closed", addressedTo: "other" })).toEqual({
      status: "ok",
      data: { queued: "your_pr_closed" },
    });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    const prompt = s.prompts[0]!;
    const context = JSON.parse(prompt.split("\n\n")[2]!);
    expect(context.follows[0].options[0]).toBe(
      "Kinds: Review requests, Pull requests merged or closed, Failed CI runs",
    );
    expect(prompt).toContain('"kind": "Pull requests merged or closed"');
    expect(prompt).toContain('"addressedTo": "other"');
    expect(prompt).toContain('"byYou": false');
    expect(prompt).toContain('"What to hear about: Only what concerns me"');
    expect(prompt).not.toContain("your_pr_closed");
    expect(prompt).not.toContain("your");
    expect(prompt).not.toContain("A different source's label");
    expect(await s.items.owedToDigest()).toMatchObject([
      {
        kind: "Pull requests merged or closed",
        line: "Pull requests merged or closed: Fix it",
      },
    ]);
    expect(s.turns[0]).toContain("Pull requests merged or closed: Fix it");
    expect(s.turns[0]).toContain('kind="Pull requests merged or closed"');
    expect(s.turns[0]).not.toContain("your_pr_closed");
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.turns.at(-1)).toContain('kind="Pull requests merged or closed"');
    expect(s.turns.at(-1)).not.toContain("your_pr_closed");
    s.stop();
  });

  it("counts a digest's overflow by kind", async () => {
    rs.useFakeTimers();
    const ids = Array.from({ length: 41 }, (_, i) => `closed-${i}`);
    const s = setup({ triage: Object.fromEntries(ids.map((id) => [id, "digest" as const])) });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    for (const id of ids) await fire(s, id, { kind: "your_pr_closed", addressedTo: "other" });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    const owed = await s.items.owedToDigest();
    expect(owed).toHaveLength(41);
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.turns.at(-1)).toContain(
      '<more source="github" kind="Pull requests merged or closed" count="36"/>',
    );
    expect(s.turns.at(-1)).not.toContain("your_pr_closed");
    s.stop();
  });

  it.each([
    "missing kind",
    "missing label",
  ])("falls back to the kind id for an event of a %s", async (missing) => {
    rs.useFakeTimers();
    const catalog = sources();
    const s = setup({ catalog, triageLine: "" });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const github = catalog.watch[0]!;
    if (missing === "missing kind") {
      github.kinds.splice(
        github.kinds.findIndex((kind) => kind.kind === "your_pr_closed"),
        1,
      );
    } else {
      Reflect.deleteProperty(github.kinds.find((kind) => kind.kind === "your_pr_closed")!, "label");
    }
    await fire(s, "closed", { kind: "your_pr_closed", addressedTo: "other" });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    const prompt = s.prompts[0]!;
    expect(prompt).toContain('"kind": "your_pr_closed"');
    expect(await s.items.owedToDigest()).toMatchObject([
      { kind: "your_pr_closed", line: "your_pr_closed: Fix it" },
    ]);
    expect(s.turns[0]).toContain('kind="your_pr_closed"');
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.turns.at(-1)).toContain('kind="your_pr_closed"');
    s.stop();
  });

  it("drops nothing in code: options, the guardian's own actions and anyone's events go to triage", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      options: { ignorePeople: ["dependabot"] },
    });
    expect(await fire(s, "own", { byYou: true })).toEqual({
      status: "ok",
      data: { queued: "review_requested" },
    });
    await fire(s, "bot", { actor: "dependabot[bot]" });
    await fire(s, "run", { byYou: true, kind: "your_ci_failed" });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    // The model sees all three, and the options as the guardian's wishes in words.
    expect(s.triaged).toEqual([["own", "bot", "run"]]);
    const prompt = s.prompts[0]!;
    expect(prompt).toContain('"byYou": true');
    expect(prompt).toContain('"What to hear about: Only what concerns me"');
    expect(prompt).toContain('"Ignore these people: dependabot"');
    expect(prompt).not.toContain('"ignorePeople"');
    s.stop();
  });

  it("marks nothing when the Concierge's turn does not run to its end, and tries again", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.turnFails.on = true;
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    // The important turn failed: e1 is still owed to the Concierge.
    expect(s.turns).toHaveLength(1);
    expect((await s.items.owedToConcierge()).map((i) => i.eventId)).toEqual(["e1"]);
    // So does the digest: nothing is marked digested.
    expect(await s.action("core:concierge_digest").execute({}, {} as never)).toEqual({
      status: "ok",
      data: { items: 0 },
    });
    expect((await s.items.owedToDigest()).map((i) => i.eventId)).toEqual(["e1", "e2"]);
    // Once turns run again, the retry delivers e1 and the digest takes both.
    s.turnFails.on = false;
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(await s.items.owedToConcierge()).toEqual([]);
    expect(await s.action("core:concierge_digest").execute({}, {} as never)).toEqual({
      status: "ok",
      data: { items: 2 },
    });
    s.stop();
  });

  it("keeps each following turn's input in its trace, labelled", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.inputLabels).toEqual(["Following · important (1)", "Following · digest (2)"]);
    // The replies are labelled with where the turn came from.
    expect(s.inputSources).toEqual([
      { type: "following", name: expect.any(String) },
      { type: "digest", name: null },
    ]);
    s.stop();
  });

  it("pushes an important turn's message with an alert and a digest's without one", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.pushLevels).toEqual(["active", "passive"]);
    s.stop();
  });

  it("hands the owed digest to the Concierge at a digest time, and an empty one when none is owed", async () => {
    const s = setup({ triage: { e1: "digest" } });
    const digest = s.action("core:concierge_digest");
    expect(await digest.execute({}, {} as never)).toEqual({ status: "ok", data: { items: 0 } });
    // Nothing new still makes one digest turn, so the guardian hears so.
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain('delivery="digest" count="0"');
    s.turns.length = 0;
    await s.items.add(
      [
        {
          eventId: "e1",
          source: "gmail",
          kind: "new_mail",
          target: "me@example.com",
          decision: "digest",
          reason: "cc",
          line: "Ana cc'd you on the offsite plan",
          url: null,
        },
      ],
      new Date(),
    );
    expect(await digest.execute({}, {} as never)).toEqual({ status: "ok", data: { items: 1 } });
    expect(s.turns[0]).toContain('delivery="digest" count="1"');
    expect(s.turns[0]).toContain("Ana cc'd you on the offsite plan");
    expect(await s.items.owedToDigest()).toEqual([]);
    s.stop();
  });

  it("keeps one digest routine per digest time while anything is followed", async () => {
    const s = setup();
    const digestKeys = () =>
      [...s.routines.values()]
        .map((r) => r.key)
        .filter((k) => k?.startsWith("concierge-digest:"))
        .sort();
    expect(digestKeys()).toEqual([]);
    await s.following().follow({ source: "gmail" });
    expect(digestKeys()).toEqual(["concierge-digest:09:00", "concierge-digest:18:00"]);
    const routine = [...s.routines.values()].find((r) => r.key === "concierge-digest:09:00")!;
    expect(routine).toMatchObject({
      actionName: "core:concierge_digest",
      trigger: { type: "schedule", localTime: "09:00", tzMode: "floating", rrule: "FREQ=DAILY" },
    });
    await s.following().setRules({ digestTimes: ["08:00"] });
    expect(digestKeys()).toEqual(["concierge-digest:08:00"]);
    await s.following().unfollow("gmail", "");
    expect(digestKeys()).toEqual([]);
    s.stop();
  });
});

describe("follows in several Concierge chats", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  const fire = (s: ReturnType<typeof setup>, id: string, target = "acme/widgets") =>
    s.action("core:concierge_follow_event").execute(
      {
        source: "github",
        target,
        eventName: "provider:event:github.pull_request",
        __triggerPayload: { keep: true, id },
      },
      {} as never,
    );

  const chatOf = async (s: ReturnType<typeof setup>, target: string) => {
    const list = await s.following().list();
    const watch = list.connectors.find((c) => c.service === "github")?.capabilities.watch;
    return watch?.follows?.find((f) => f.target === target)?.chat;
  };

  it("reports a new follow to the chat that asked, and the main chat when none did", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = null;
    await s.following().follow({ source: "github", target: "acme/other" });
    expect(await chatOf(s, "acme/widgets")).toEqual({
      id: "calendar",
      name: "Calendar",
      main: false,
    });
    expect(await chatOf(s, "acme/other")).toEqual({
      id: "concierge",
      name: "Concierge",
      main: true,
    });
    s.stop();
  });

  it("reports a follow set in a chat on a connection to that chat", async () => {
    const s = setup();
    s.connectionChats.set("discord-900", {
      id: "discord-900",
      channel: "discord_app",
      threadId: "900",
      name: "#team",
    });
    s.calling.chat = "discord-900";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    expect(await chatOf(s, "acme/widgets")).toEqual({
      id: "discord-900",
      name: "#team",
      main: false,
    });
    s.stop();
  });

  it("keeps a follow's chat when another chat follows it again, and says where it reports", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s
      .action("core:concierge_follow")
      .execute({ source: "github", target: "acme/widgets" }, {} as never);
    s.calling.chat = "concierge";
    const again = await s
      .action("core:concierge_follow")
      .execute({ source: "github", target: "acme/widgets" }, {} as never);
    expect(again).toMatchObject({
      status: "ok",
      data: { chat: { id: "calendar" }, note: expect.stringContaining('chatId "concierge"') },
    });
    expect(await chatOf(s, "acme/widgets")).toMatchObject({ id: "calendar" });
    s.stop();
  });

  it("moves a follow's alerts to another chat with chatId, and refuses a chat that is not a Concierge chat", async () => {
    const s = setup();
    await s.following().follow({ source: "github", target: "acme/widgets" });
    const moved = await s
      .action("core:concierge_following_configure")
      .execute({ source: "github", target: "acme/widgets", chatId: "calendar" }, {} as never);
    expect(moved.status).toBe("ok");
    expect(await chatOf(s, "acme/widgets")).toMatchObject({ id: "calendar" });
    const refused = await s
      .action("core:concierge_following_configure")
      .execute({ source: "github", target: "acme/widgets", chatId: "task-1" }, {} as never);
    expect(refused).toMatchObject({ status: "error" });
    expect(await chatOf(s, "acme/widgets")).toMatchObject({ id: "calendar" });
    s.stop();
  });

  it("keeps connection notifications on the legacy sender rather than comparing a platform id to a staged Rome id", async () => {
    rs.useFakeTimers();
    const s = setup();
    s.connectionChats.set("discord-900", {
      id: "discord-900",
      channel: "discord_app",
      threadId: "900",
      name: "#team",
    });
    s.calling.chat = "discord-900";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    let durableCalls = 0;
    s.service.deliverImportant = async () => {
      durableCalls++;
      throw new Error("must not call durable local publisher");
    };
    await fire(s, "external", "acme/widgets");
    await rs.advanceTimersByTimeAsync(5 * 60000);
    expect(durableCalls).toBe(0);
    expect(s.turnChats).toEqual(["discord-900"]);
    await rs.advanceTimersByTimeAsync(5 * 60000);
    expect(s.turnChats).toHaveLength(1);
    s.stop();
  });

  it("tells each chat its own follows' important items, one turn per chat, and an archived chat's to the main chat", async () => {
    rs.useFakeTimers();
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = null;
    await s.following().follow({ source: "github", target: "acme/other" });
    await fire(s, "e1", "acme/widgets");
    await fire(s, "e2", "acme/other");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats.sort()).toEqual(["calendar", "concierge"]);
    const calendarTurn = s.turns[s.turnChats.indexOf("calendar")];
    expect(calendarTurn).toContain("line for e1");
    expect(calendarTurn).not.toContain("line for e2");
    // Archived: what still reports to it goes to the main chat.
    s.liveChats.delete("calendar");
    s.turnChats.length = 0;
    await fire(s, "e3", "acme/widgets");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual(["concierge"]);
    s.stop();
  });

  describe("digest per chat", () => {
    /** One digest-class item in the calendar chat (e1) and one in the main chat (e2). */
    const withItemsInTwoChats = async () => {
      rs.useFakeTimers();
      const s = setup({ triage: { e1: "digest", e2: "digest" } });
      s.calling.chat = "calendar";
      await s.following().follow({ source: "github", target: "acme/widgets" });
      s.calling.chat = null;
      await s.following().follow({ source: "github", target: "acme/other" });
      await fire(s, "e1", "acme/widgets");
      await fire(s, "e2", "acme/other");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      s.turnChats.length = 0;
      s.turns.length = 0;
      s.inputLabels.length = 0;
      s.pushLevels.length = 0;
      return s;
    };
    const digest = (s: ReturnType<typeof setup>) =>
      s.action("core:concierge_digest").execute({}, {} as never);
    /** The digest turn sent to one chat. */
    const turnIn = (s: ReturnType<typeof setup>, chatId: string) =>
      s.turns[s.turnChats.indexOf(chatId)] ?? "";

    it("sends each chat the digest of its own follows, flat, and marks them all", async () => {
      const s = await withItemsInTwoChats();
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 2 } });
      expect([...s.turnChats].sort()).toEqual(["calendar", "concierge"]);
      const calendar = turnIn(s, "calendar");
      const main = turnIn(s, "concierge");
      expect(calendar).toContain("line for e1");
      expect(calendar).not.toContain("line for e2");
      expect(calendar).toContain('delivery="digest" count="1"');
      expect(main).toContain("line for e2");
      expect(main).not.toContain("line for e1");
      expect(main).toContain('delivery="digest" count="1"');
      expect(calendar + main).not.toContain("<chat");
      expect(s.inputLabels).toEqual(["Following · digest (1)", "Following · digest (1)"]);
      expect(s.pushLevels).toEqual(["passive", "passive"]);
      expect(await s.items.owedToDigest()).toEqual([]);
      s.stop();
    });

    it.each([
      ["a turn that does not run to its end", "ends"],
      ["a turn that throws", "throws"],
    ] as const)("leaves only that chat's items owed after %s", async (_name, how) => {
      const s = await withItemsInTwoChats();
      s.failingChats[how].add("calendar");
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 1 } });
      expect([...s.turnChats].sort()).toEqual(["calendar", "concierge"]);
      expect((await s.items.owedToDigest()).map((i) => i.eventId)).toEqual(["e1"]);
      // The next digest brings only what is still owed, to the chat it belongs to.
      s.failingChats[how].clear();
      s.turnChats.length = 0;
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 1 } });
      expect(s.turnChats).toEqual(["calendar"]);
      expect(await s.items.owedToDigest()).toEqual([]);
      s.stop();
    });

    it("sends the main chat one empty digest when nothing is owed, however many chats follow", async () => {
      const s = await withItemsInTwoChats();
      await digest(s);
      s.turnChats.length = 0;
      s.turns.length = 0;
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 0 } });
      expect(s.turnChats).toEqual(["concierge"]);
      expect(s.turns[0]).toContain('delivery="digest" count="0"');
      s.stop();
    });

    it("sends the main chat no digest when only a topic chat has items", async () => {
      rs.useFakeTimers();
      const s = setup({ triage: { e1: "digest" } });
      s.calling.chat = "calendar";
      await s.following().follow({ source: "github", target: "acme/widgets" });
      await fire(s, "e1", "acme/widgets");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      s.turnChats.length = 0;
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 1 } });
      expect(s.turnChats).toEqual(["calendar"]);
      s.stop();
    });

    /** A no-response note for task `id` in a chat's next digest. */
    const noResponseNote = (id: string): DigestTaskNotes => ({
      text: `<task_review>\n<ended_no_response task="${id}" title="Flights"/>\n</task_review>`,
      noResponse: [id],
    });

    it("gives a chat with only task notes a digest turn that lists them", async () => {
      const s = setup();
      s.taskNotes.set("calendar", noResponseNote("t1"));
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 0 } });
      // Something is owed in the calendar chat, so the main chat gets no empty digest.
      expect(s.turnChats).toEqual(["calendar"]);
      expect(turnIn(s, "calendar")).toContain('<ended_no_response task="t1"');
      expect(s.taskNotes.size).toBe(0);
      s.stop();
    });

    it("gives the main chat its task notes when only another chat has items", async () => {
      rs.useFakeTimers();
      const s = setup({ triage: { e1: "digest" } });
      s.calling.chat = "calendar";
      await s.following().follow({ source: "github", target: "acme/widgets" });
      await fire(s, "e1", "acme/widgets");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      s.turnChats.length = 0;
      s.turns.length = 0;
      s.taskNotes.set("concierge", noResponseNote("t1"));
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 1 } });
      expect([...s.turnChats].sort()).toEqual(["calendar", "concierge"]);
      expect(turnIn(s, "concierge")).toContain('delivery="digest" count="0"');
      expect(turnIn(s, "concierge")).toContain('<ended_no_response task="t1"');
      s.stop();
    });

    it.each([
      ["a turn that does not run to its end", "ends"],
      ["a turn that throws", "throws"],
    ] as const)("keeps a chat's task notes for the next digest after %s", async (_name, how) => {
      const s = setup();
      const note = noResponseNote("t1");
      s.taskNotes.set("calendar", note);
      s.failingChats[how].add("calendar");
      await digest(s);
      expect(s.taskNotes.get("calendar")).toBe(note);
      s.failingChats[how].clear();
      s.turnChats.length = 0;
      await digest(s);
      expect(s.turnChats).toContain("calendar");
      expect(s.taskNotes.size).toBe(0);
      s.stop();
    });

    it("sends exactly one empty digest, to the main chat, when nothing is owed and no chat has notes", async () => {
      const s = setup();
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 0 } });
      expect(s.turnChats).toEqual(["concierge"]);
      expect(s.turns[0]).toContain('delivery="digest" count="0"');
      expect(s.turns[0]).not.toContain("task_review");
      s.stop();
    });

    it("sends an archived chat's items to the main chat, in its one digest", async () => {
      const s = await withItemsInTwoChats();
      s.liveChats.delete("calendar");
      expect(await digest(s)).toEqual({ status: "ok", data: { items: 2 } });
      expect(s.turnChats).toEqual(["concierge"]);
      expect(s.turns[0]).toContain('delivery="digest" count="2"');
      expect(s.turns[0]).toContain("line for e1");
      expect(s.turns[0]).toContain("line for e2");
      expect(s.inputLabels).toEqual(["Following · digest (2)"]);
      expect(await s.items.owedToDigest()).toEqual([]);
      s.stop();
    });
  });

  it("moves a retired chat's follows and owed items to the main chat", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e1: "digest" } });
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await fire(s, "e1", "acme/widgets");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect((await s.items.owedToDigest()).map((i) => i.chatId)).toEqual(["calendar"]);
    expect(await s.following().moveToMainChat("calendar")).toBe(1);
    expect(await chatOf(s, "acme/widgets")).toMatchObject({ id: "concierge", main: true });
    expect((await s.items.owedToDigest()).map((i) => i.chatId)).toEqual([null]);
    s.stop();
  });

  it("lists a chat's follows for the Tasks panel from what is stored, asking no provider", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await s.following().follow({ source: "github", target: "acme/gadgets" });
    s.calling.chat = null;
    await s.following().configure({
      source: "github",
      target: "acme/gadgets",
      kinds: {
        review_requested: false,
        your_pr_closed: false,
        your_ci_failed: false,
        new_pr_or_issue: false,
      },
    });
    const asked = () => s.calls.filter(([name]) => name === "connector_watch_sources").length;
    const before = asked();
    const rows = await s.following().followsIn!("calendar", GUARDIAN_OWNER);
    expect(asked()).toBe(before);
    expect(rows.map((r) => [r.label, r.target, r.state])).toEqual([
      ["GitHub", "acme/widgets", "active"],
      ["GitHub", "acme/gadgets", "off"],
    ]);
    s.stop();
  });

  it("answers a follow's state from the sources read last, and tells the list when a fresh read changes it or its label", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    s.calling.chat = "calendar";
    await s.following().follow({ source: "gmail" });
    s.calling.chat = null;
    options.gmailStatus = "error";
    // `list` reads the sources, as the connector list does: they are warm now.
    await s.following().list();
    const asked = () => s.calls.filter(([name]) => name === "connector_watch_sources").length;
    const before = asked();
    let told = 0;
    const stop = s.following().onChange!(() => told++);
    const stateIn = async () =>
      (await s.following().followsIn!("calendar", GUARDIAN_OWNER)).map((r) => r.state);
    expect(await stateIn()).toEqual(["unavailable"]);
    expect(asked()).toBe(before);
    // Past the TTL it answers at once from the last read, and reads the sources again.
    options.gmailStatus = "ready";
    let answer = () => {};
    options.sourcesHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(Date.now() + 31_000);
    expect(await stateIn()).toEqual(["unavailable"]);
    // A second answer while that read runs starts no other.
    expect(await stateIn()).toEqual(["unavailable"]);
    answer();
    await rs.waitFor(() => expect(told).toBe(1));
    expect(asked()).toBe(before + 1);
    expect(await stateIn()).toEqual(["active"]);
    // A read that changes no follow tells nobody.
    await s.following().list();
    expect(told).toBe(1);
    // A read that renames the follow's source tells the list too.
    const renamed = sources("ready");
    options.catalog = {
      ...renamed,
      watch: renamed.watch.map((w) => (w.service === "gmail" ? { ...w, label: "Google Mail" } : w)),
    };
    rs.setSystemTime(Date.now() + 31_000);
    await stateIn();
    await rs.waitFor(() => expect(told).toBe(2));
    expect((await s.following().followsIn!("calendar", GUARDIAN_OWNER))[0]?.label).toBe(
      "Google Mail",
    );
    // A chat with no follows reads no source, however old the last read.
    rs.setSystemTime(Date.now() + 31_000);
    const asking = asked();
    expect(await s.following().followsIn!("concierge", GUARDIAN_OWNER)).toEqual([]);
    expect(asked()).toBe(asking);
    stop();
    s.stop();
  });

  it("marks the follows an archive moves, until they move again, and moves them back on restore", async () => {
    const s = setup();
    s.liveChats.set("trips", { id: "trips", name: "Trips", main: false });
    s.calling.chat = "calendar";
    for (const target of ["acme/widgets", "acme/gadgets", "acme/gizmos"]) {
      await s.following().follow({ source: "github", target });
    }
    s.calling.chat = null;
    // A delete's move marks nothing; an archive's marks each follow it moves.
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(3);
    s.liveChats.delete("calendar");
    const moved = async () =>
      (await s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER)).map((f) => f.target);
    expect(await moved()).toEqual(["acme/widgets", "acme/gadgets", "acme/gizmos"]);
    // Another owner has none of them.
    expect(await s.following().followsMovedFrom("calendar", null, "visitor:acct-ann")).toEqual([]);
    // Ended in the main chat, moved to another chat, or changed where it is: only the last stays.
    await s.following().unfollow("github", "acme/gizmos", GUARDIAN_OWNER);
    await s.following().configure({ source: "github", target: "acme/gadgets", chatId: "trips" });
    await s.following().configure({
      source: "github",
      target: "acme/widgets",
      chatId: "concierge",
      preference: "only failures",
    });
    expect(await moved()).toEqual(["acme/widgets"]);

    s.liveChats.set("calendar", { id: "calendar", name: "Calendar", main: false });
    expect(await s.following().restoreToChat("calendar", null, GUARDIAN_OWNER, true)).toBe(1);
    expect(await chatOf(s, "acme/widgets")).toMatchObject({ id: "calendar" });
    expect(await chatOf(s, "acme/gadgets")).toMatchObject({ id: "trips" });
    expect(await moved()).toEqual([]);
    s.stop();
  });

  it("lists what an archive moved or would move without holding up a follow change behind a slow source", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = null;
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(1);
    // Past the sources' TTL, a provider that does not answer yet.
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(Date.now() + 31_000);
    let answer = () => {};
    options.sourcesHeld = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const moved = s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER);
    const inChat = s.following().followsOfChat("concierge", GUARDIAN_OWNER);
    // The unarchive's own change goes through while those lists still wait.
    expect(await s.following().restoreToChat("calendar", null, GUARDIAN_OWNER, false)).toBe(0);
    answer();
    expect(await moved).toEqual([{ source: "github", label: "GitHub", target: "acme/widgets" }]);
    await inChat;
    s.stop();
  });

  it("keeps an archive's follows in the main chat when the restore says so, and forgets they moved", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = null;
    expect(await s.following().moveToMainChat("calendar", null)).toBe(1);
    // Moved by a delete: nothing to move back.
    expect(await s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER)).toEqual([]);
    await s.following().configure({ source: "github", target: "acme/widgets", chatId: "calendar" });
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(1);
    expect(await s.following().restoreToChat("calendar", null, GUARDIAN_OWNER, false)).toBe(0);
    expect(await chatOf(s, "acme/widgets")).toMatchObject({ id: "concierge", main: true });
    expect(await s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER)).toEqual([]);
    s.stop();
  });

  it("lists only one chat's follows of one owner, and ending them keeps another person's routines", async () => {
    const s = setup();
    const ann = "visitor:acct-ann";
    const annMainChat = mainChatIdOf(ann);
    s.liveChats.set(annMainChat, { id: annMainChat, name: "Concierge", main: true });
    s.chatOwners.set(annMainChat, ann);
    // The guardian follows two repositories from two chats; Ann follows one of them.
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = null;
    await s.following().follow({ source: "github", target: "acme/gadgets" });
    s.calling.chat = annMainChat;
    await s
      .action("core:concierge_follow")
      .execute({ source: "github", target: "acme/widgets" }, {} as never);
    s.calling.chat = null;
    expect(await s.following().followsOfChat("calendar", GUARDIAN_OWNER)).toEqual([
      { source: "github", label: "GitHub", target: "acme/widgets" },
    ]);
    // Another owner's follow of the same target is not this chat's.
    expect(await s.following().followsOfChat("calendar", ann)).toEqual([]);

    expect(await s.following().unfollow("github", "acme/widgets", GUARDIAN_OWNER)).toEqual({
      removed: true,
    });
    expect(await s.following().followsOfChat("calendar", GUARDIAN_OWNER)).toEqual([]);
    // Ann still follows it, so its routines stay; the guardian's other follow is untouched.
    expect(keys(s)).toContain(
      "concierge-follow:github:acme/widgets:provider:event:github.pull_request",
    );
    expect(keys(s)).toContain(
      "concierge-follow:github:acme/gadgets:provider:event:github.pull_request",
    );
    // Once Ann ends hers too, the routines go.
    await s.following().unfollow("github", "acme/widgets", ann);
    expect(keys(s).some((key) => key?.includes("acme/widgets"))).toBe(false);
    s.stop();
  });

  const ANN = "visitor:acct-ann";
  const annMain = mainChatIdOf(ANN);
  /** Ann, a dashboard admin, with her own main Concierge chat. */
  const withAnn = (s: ReturnType<typeof setup>) => {
    s.liveChats.set(annMain, { id: annMain, name: "Concierge", main: true });
    s.chatOwners.set(annMain, ANN);
    return s;
  };

  it("tells a visitor's follow only to them, and digests it in their main chat at their times", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup({ triage: { e1: "important", e2: "digest" } }));
    s.calling.chat = annMain;
    await s
      .action("core:concierge_follow")
      .execute({ source: "github", target: "acme/widgets" }, {} as never);
    s.calling.chat = null;
    // The guardian follows nothing, and Ann's follow is not in their list.
    expect(await chatOf(s, "acme/widgets")).toBeUndefined();
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual([annMain]);
    expect(s.turns.at(-1)).toContain("line for e1");

    // Her digest routines are her own, and only her digest holds her items.
    const digestKeys = [...s.routines.values()]
      .map((r) => r.key)
      .filter((k) => k?.startsWith("concierge-digest:"))
      .sort();
    expect(digestKeys).toEqual([
      `concierge-digest:${annMain}:09:00`,
      `concierge-digest:${annMain}:18:00`,
    ]);
    s.turnChats.length = 0;
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.turns.at(-1)).not.toContain("line for e2");
    await s.action("core:concierge_digest").execute({ owner: ANN }, {} as never);
    expect(s.turnChats.at(-1)).toBe(annMain);
    expect(s.turns.at(-1)).toContain("line for e2");
    s.stop();
  });

  it("tells one event to each person who follows it, and keeps the routine while anyone does", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup());
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "github", target: "acme/widgets" }, ANN);
    s.calling.chat = null;
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect([...s.turnChats].sort()).toEqual([annMain, "concierge"].sort());
    for (const turn of s.turns) expect(turn).toContain("line for e1");

    // Ann stops following; the guardian's follow keeps the routine and still hears.
    await s.following().unfollow("github", "acme/widgets", ANN);
    expect(
      [...s.routines.values()].some((r) =>
        r.key?.startsWith("concierge-follow:github:acme/widgets:"),
      ),
    ).toBe(true);
    s.turnChats.length = 0;
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual(["concierge"]);
    s.stop();
  });

  it("fixes a visitor's digest to their own zone, rebuilt when it changes, and floats the guardian's", async () => {
    const s = withAnn(setup());
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "github", target: "acme/widgets" }, ANN);
    s.calling.chat = null;
    const triggerOf = (key: string) => [...s.routines.values()].find((r) => r.key === key)?.trigger;
    await s.following().setTimezone(ANN, "Asia/Shanghai");
    expect(triggerOf(`concierge-digest:${annMain}:09:00`)).toMatchObject({
      tzMode: "fixed",
      tzid: "Asia/Shanghai",
      localTime: "09:00",
    });
    await s.following().setTimezone(ANN, "Europe/Paris");
    expect(triggerOf(`concierge-digest:${annMain}:09:00`)).toMatchObject({
      tzMode: "fixed",
      tzid: "Europe/Paris",
    });
    expect(triggerOf("concierge-digest:09:00")).toMatchObject({ tzMode: "floating" });
    // Their scheduled tasks move with them; the guardian's float on their own.
    expect(s.movedZones).toEqual([
      [ANN, "Asia/Shanghai"],
      [ANN, "Europe/Paris"],
    ]);
    s.stop();
  });

  it("makes each digest act for the person whose Concierge it serves, and a follow watcher for no one", async () => {
    const s = withAnn(setup());
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "github", target: "acme/widgets" }, ANN);
    s.calling.chat = null;
    expect(s.creators.get(`concierge-digest:${annMain}:09:00`)).toEqual({ owner: ANN });
    expect(s.creators.get("concierge-digest:09:00")).toEqual({ owner: "guardian" });
    const watchers = [...s.creators].filter(([key]) => key?.startsWith("concierge-follow:"));
    expect(watchers.length).toBeGreaterThan(0);
    for (const [, creator] of watchers) expect(creator).toEqual({ kind: "anonymous" });
    s.stop();
  });

  it("keeps a follow its owner's when its chat is gone and nothing else remembers whose it was", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup({ triage: { e1: "important" } }));
    s.liveChats.set("ann-topic", { id: "ann-topic", name: "Trips", main: false });
    s.chatOwners.set("ann-topic", ANN);
    s.calling.chat = "ann-topic";
    await s.following().follow({ source: "github", target: "acme/widgets" }, ANN);
    s.calling.chat = null;
    // The topic chat is gone, and with it every record of whose it was.
    s.liveChats.delete("ann-topic");
    s.chatOwners.delete("ann-topic");
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual([annMain]);
    expect(await s.items.owedToDigest()).toEqual([]);
    s.stop();
  });

  it("keeps an event queued before an unfollow its owner's, never the guardian's", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup({ triage: { e1: "important" } }));
    s.calling.chat = annMain;
    await s.following().follow({ source: "github", target: "acme/widgets" }, ANN);
    s.calling.chat = null;
    await fire(s, "e1");
    // Ann stops following while the event waits in the batch.
    await s.following().unfollow("github", "acme/widgets", ANN);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual([annMain]);
    expect((await s.items.owedToDigest(ANN)).map((i) => i.chatId)).toEqual([annMain]);
    expect(await s.items.owedToDigest()).toEqual([]);
    s.stop();
  });

  it("keeps each person's quiet hours to themselves", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T23:00:00.000Z"));
    const s = withAnn(setup());
    await s.following().follow({ source: "github", target: "acme/widgets" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "github", target: "acme/widgets" }, ANN);
    await s.following().setRules({ quietHours: { start: "22:00", end: "08:00" } }, ANN);
    await s.following().setTimezone(ANN, "UTC");
    s.calling.chat = null;
    expect((await s.following().list()).rules.quietHours).toBeNull();
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    // Ann is in her quiet hours; the guardian is not.
    expect(s.turnChats).toEqual(["concierge"]);
    s.stop();
  });
});

describe("a source that replaces another", () => {
  /** The catalog once Gmail moved from the `gmail` source to `google`, reading `account`. */
  const movedToGoogle = (account: string | null = "me@example.com"): ProviderSources => {
    const base = sources();
    const { account: _old, ...gmail } = base.watch.find((w) => w.service === "gmail")!;
    return {
      services: base.services.filter((service) => service.service !== "gmail"),
      watch: [
        ...base.watch.filter((w) => w.service !== "gmail"),
        {
          ...gmail,
          service: "google",
          ...(account
            ? { account }
            : { status: "not_connected" as const, statusReason: "Gmail is not connected." }),
          replaces: ["gmail"],
          kinds: gmail.kinds.map((kind) => ({
            ...kind,
            triggers: [{ eventName: "provider:event:google.gmail_new_message" }],
          })),
        },
      ],
    };
  };
  const follows = guardianFollows;
  /** Adds a follow of the old source like the guardian's of the new one, as a restore could leave. */
  const addStale = (s: ReturnType<typeof setup>, change: Partial<FollowSetting>) => {
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    s.settings.set(FOLLOW_SETTINGS_KEY, {
      guardian: { ...guardian, gmail: { ...guardian!.google!, ...change } },
    });
  };

  it("moves its follows at a restore, with their settings, and remakes their routines", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({
      source: "gmail",
      options: { recipients: "to" },
      preference: "Only my landlord.",
    });
    const before = follows(s)[0]!;
    expect(keys(s)).toEqual([
      "concierge-follow:gmail:me@example.com:provider:event:gmail.gmail_new_gmail_message",
    ]);

    options.catalog = movedToGoogle();
    await s.restore();

    expect(follows(s)).toEqual([{ ...before, source: "google" }]);
    expect(keys(s)).toEqual([
      "concierge-follow:google:me@example.com:provider:event:google.gmail_new_message",
    ]);
    // The new source is subscribed at once.
    expect(s.calls).toContainEqual([
      "connector_watch_ensure",
      expect.objectContaining({ source: "google", target: "me@example.com", dryRun: false }),
    ]);
    s.stop();
  });

  it("keeps a follow the owner already has at the new source, and drops the old one", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail", preference: "Old wish." });
    options.catalog = movedToGoogle();
    await s.restore();
    await s.following().configure({
      source: "google",
      target: "me@example.com",
      preference: "New wish.",
    });
    // A stale record of the old source, as a second Rome or a restore could leave.
    addStale(s, {});

    await s.restore();

    expect(follows(s).map((f) => [f.source, f.preference])).toEqual([["google", "New wish."]]);
    s.stop();
  });

  it("leaves the follows alone while the old source is still listed", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail" });
    const both = movedToGoogle();
    options.catalog = { ...both, watch: [...sources().watch, ...both.watch.slice(-1)] };

    await s.restore();

    expect(follows(s).map((f) => f.source)).toEqual(["gmail"]);
    s.stop();
  });

  it("moves nothing when the new routines cannot be made, and moves them on the next check", async () => {
    const options: Parameters<typeof setup>[0] = { routineCreateFails: { on: false } };
    const s = setup(options);
    await s.following().follow({ source: "gmail", preference: "Only my landlord." });
    options.catalog = movedToGoogle();
    options.routineCreateFails!.on = true;

    await s.restore();
    expect(follows(s).map((f) => f.source)).toEqual(["gmail"]);
    expect(keys(s)).toEqual([
      "concierge-follow:gmail:me@example.com:provider:event:gmail.gmail_new_gmail_message",
    ]);

    options.routineCreateFails!.on = false;
    await s.restore();
    expect(follows(s).map((f) => [f.source, f.preference])).toEqual([
      ["google", "Only my landlord."],
    ]);
    expect(keys(s)).toEqual([
      "concierge-follow:google:me@example.com:provider:event:google.gmail_new_message",
    ]);
    s.stop();
  });

  it("follows the mailbox the new source reads, and keeps one follow of it per owner", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail", preference: "Old wish." });
    options.catalog = movedToGoogle("new@example.com");

    await s.restore();
    expect(follows(s).map((f) => [f.source, f.target, f.account, f.preference])).toEqual([
      ["google", "new@example.com", "new@example.com", "Old wish."],
    ]);
    expect(keys(s)).toEqual([
      "concierge-follow:google:new@example.com:provider:event:google.gmail_new_message",
    ]);

    // A stale record of the old mailbox's follow is dropped, not added as a second follow.
    addStale(s, { target: "me@example.com", preference: "Stale." });
    await s.restore();
    expect(follows(s).map((f) => [f.source, f.target, f.preference])).toEqual([
      ["google", "new@example.com", "Old wish."],
    ]);
    expect(keys(s)).toEqual([
      "concierge-follow:google:new@example.com:provider:event:google.gmail_new_message",
    ]);
    s.stop();
  });

  it("waits for the new source to read a mailbox before moving a follow to it", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail", preference: "Only my landlord." });
    options.catalog = movedToGoogle(null);

    await s.restore();
    expect(follows(s).map((f) => [f.source, f.target])).toEqual([["gmail", "me@example.com"]]);

    options.catalog = movedToGoogle("new@example.com");
    await s.restore();
    expect(follows(s).map((f) => [f.source, f.target, f.account, f.preference])).toEqual([
      ["google", "new@example.com", "new@example.com", "Only my landlord."],
    ]);
    s.stop();
  });

  it("follows the source that replaced a gone one when asked by the old name", async () => {
    const options: Parameters<typeof setup>[0] = { catalog: movedToGoogle() };
    const s = setup(options);
    await s.following().follow({ source: "gmail" });
    expect(follows(s).map((f) => [f.source, f.target])).toEqual([["google", "me@example.com"]]);
    s.stop();
  });

  it("lets only a provider shipped with Rome take over a gone source's follows", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    await s.following().follow({ source: "gmail", preference: "Only my landlord." });
    const google = movedToGoogle().watch.find((w) => w.service === "google")!;
    // Gmail's source is gone, and another app claims to replace it.
    options.catalog = { ...sources(), watch: sources().watch.filter((w) => w.service !== "gmail") };
    options.second = { services: [], watch: [{ ...google, service: "other" }] };

    await s.restore();
    expect(follows(s).map((f) => f.source)).toEqual(["gmail"]);
    await expect(s.following().follow({ source: "gmail" })).rejects.toThrow(
      /cannot follow "gmail"/,
    );
    s.stop();
  });
});

describe("delivery", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  const fire = (s: ReturnType<typeof setup>, id: string) =>
    s.action("core:concierge_follow_event").execute(
      {
        source: "github",
        target: "acme/widgets",
        eventName: "provider:event:github.pull_request",
        __triggerPayload: { keep: true, id },
      },
      {} as never,
    );

  it("has both on for a follow that names none, and changes one switch at a time", async () => {
    const s = setup();
    const made = await s.following().follow({ source: "gmail" });
    expect(made.delivery).toEqual({ now: true, digest: true });
    const changed = await s.following().configure({ source: "gmail", delivery: { now: false } });
    expect(changed?.delivery).toEqual({ now: false, digest: true });
    const list = await s.following().list();
    expect(watchIn(list, "gmail")?.follows?.[0]?.delivery).toEqual({ now: false, digest: true });
    s.stop();
  });

  it("refuses both off, and a switch it does not know", async () => {
    const s = setup();
    await s.following().follow({ source: "gmail", delivery: { now: false } });
    await expect(
      s.following().configure({ source: "gmail", delivery: { digest: false } }),
    ).rejects.toThrow("now or digest on");
    await expect(
      s.following().configure({
        source: "gmail",
        delivery: { later: true } as unknown as { now: boolean },
      }),
    ).rejects.toThrow('no "later"');
    s.stop();
  });

  it("keeps an important item of a follow told only in the digest for the digest", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      delivery: { now: false, digest: true },
    });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["e1", "e2"]]);
    // No important turn: the item waits for the digest, important first.
    expect(s.turns).toEqual([]);
    expect(await s.items.owedToConcierge()).toEqual([]);
    // Triage reads it as told only once the digest told it.
    const toldBefore = () => JSON.parse(s.prompts.at(-1)!.split("\n\n")[2]!).recentlyTold;
    await fire(s, "e3");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(toldBefore()).toEqual([]);
    const digest = await s.action("core:concierge_digest").execute({}, {} as never);
    expect(digest).toMatchObject({ status: "ok", data: { items: 3 } });
    expect(s.turns.at(-1)).toMatch(/line for e1[\s\S]*line for e2/);
    await fire(s, "e4");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(toldBefore()).toHaveLength(2);
    s.stop();
  });

  it("tells an important item of a follow with no digest at once, and delivers nothing else", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({
      source: "github",
      target: "acme/widgets",
      delivery: { now: true, digest: false },
    });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("line for e1");
    // Neither item is owed to the digest: e1 was told, e2 had nowhere to go.
    expect(await s.items.owedToDigest()).toEqual([]);
    s.stop();
  });

  it.each([
    "failed",
    "missing",
    "unsure",
  ])("keeps %s triage reachable for a now-only follow", async (mode) => {
    rs.useFakeTimers();
    const s = setup({
      triage: { e1: "digest" },
      triageFails: mode === "failed",
      triageMissing: mode === "missing" ? ["e1"] : [],
      triageUncertain: mode === "unsure" ? ["e1"] : [],
    });
    await s
      .following()
      .follow({ source: "github", target: "acme/widgets", delivery: { now: true, digest: false } });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("Not classified:");
    expect(await s.items.owedToConcierge()).toEqual([]);
    expect([...s.routines.values()].filter((r) => r.key?.startsWith("concierge-digest:"))).toEqual(
      [],
    );
    s.stop();
  });

  it("keeps a held now-only item when its follow becomes digest-only", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2026-12-15T23:00:00Z"));
    const s = setup();
    await s.following().setRules({ quietHours: { start: "00:00", end: "23:59" } });
    await s
      .following()
      .follow({ source: "github", target: "acme/widgets", delivery: { now: true, digest: false } });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toEqual([]);
    expect((await s.items.owedToConcierge()).map((i) => i.eventId)).toEqual(["e1"]);
    await s.following().configure({
      source: "github",
      target: "acme/widgets",
      delivery: { now: false, digest: true },
    });
    await s.action("core:concierge_digest").execute({}, {} as never);
    expect(s.turns.at(-1)).toContain("line for e1");
    s.stop();
  });

  it("removes digest schedules when only disabled owed items remain", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e1: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    await s
      .following()
      .configure({ source: "github", target: "acme/widgets", delivery: { digest: false } });
    expect([...s.routines.values()].filter((r) => r.key?.startsWith("concierge-digest:"))).toEqual(
      [],
    );
    s.stop();
  });

  it("schedules no digest for a person whose follows all have it off", async () => {
    const s = setup();
    await s.following().follow({ source: "gmail", delivery: { now: true, digest: false } });
    const digests = () =>
      [...s.routines.values()].filter((r) => r.key?.startsWith("concierge-digest:"));
    expect(digests()).toEqual([]);
    await s.following().configure({ source: "gmail", delivery: { digest: true } });
    expect(digests().length).toBeGreaterThan(0);
    s.stop();
  });

  it("leaves out of the digest the items a follow kept before its digest was turned off", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e1: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect((await s.items.owedToDigest()).map((i) => i.eventId)).toEqual(["e1"]);
    await s.following().configure({
      source: "github",
      target: "acme/widgets",
      delivery: { digest: false },
    });
    const digest = await s.action("core:concierge_digest").execute({}, {} as never);
    expect(digest).toMatchObject({ status: "ok", data: { items: 0 } });
    expect(await s.items.owedToDigest()).toEqual([]);
    s.stop();
  });
});

describe("a retired source", () => {
  /** The connector's answer once GitHub is retired. */
  const retired = (retires?: ProviderSources["retires"]): ProviderSources => {
    const all = sources();
    return {
      ...all,
      watch: all.watch.filter((w) => w.service !== "github"),
      ...(retires ? { retires } : {}),
    };
  };
  const githubKeys = (s: ReturnType<typeof setup>) =>
    keys(s).filter((key) => key?.includes(":github:"));

  it("ends its follows and routines, and tells each owner once per chat", async () => {
    const catalog = { current: sources() };
    const s = setup({ language: "zh-CN", catalogRef: catalog });
    // The follows are made while GitHub can still be followed.
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await s.following().follow({ source: "github", target: "acme/gadgets" });
    await s.following().follow({ source: "gmail" });
    s.calling.chat = "calendar";
    await s.following().follow({ source: "github", target: "acme/tools" });
    s.calling.chat = null;
    expect(githubKeys(s).length).toBeGreaterThan(0);
    catalog.current = retired([{ source: "github", label: "GitHub" }]);
    await s.restore();
    expect(githubKeys(s)).toEqual([]);
    expect(guardianFollows(s).filter((f) => f.ended)).toHaveLength(3);
    const list = await s.following().list();
    expect(watchIn(list, "gmail")?.follows).toHaveLength(1);
    // One notice for the main chat's two follows, one for the topic chat's.
    expect(s.said.map(([chat]) => chat).sort()).toEqual(["calendar", "concierge"]);
    const main = s.said.find(([chat]) => chat === "concierge")?.[1] as { content: string };
    expect(main.content).toContain(
      "Rome 不再关注这些了：GitHub acme/widgets、GitHub acme/gadgets。",
    );
    expect(main.content).toContain("每天早上汇总我的 PR 和 issue");
    // A second check finds nothing left to end, and says nothing again.
    await s.restore();
    expect(s.said).toHaveLength(2);
    s.stop();
  });

  it("keeps the digest of an owner whose last follow ended until their items are delivered", async () => {
    rs.useFakeTimers();
    const catalog = { current: sources() };
    const s = setup({ catalogRef: catalog, triage: { e1: "digest" } });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    await s.action("core:concierge_follow_event").execute(
      {
        source: "github",
        target: "acme/widgets",
        eventName: "provider:event:github.pull_request",
        __triggerPayload: { keep: true, id: "e1" },
      },
      {} as never,
    );
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    catalog.current = retired([{ source: "github", label: "GitHub" }]);
    await s.restore();
    const digests = () =>
      [...s.routines.values()].filter((r) => r.key?.startsWith("concierge-digest:"));
    // The follow is gone, but its item is still owed: the digest stays.
    expect(digests().length).toBeGreaterThan(0);
    const digest = await s.action("core:concierge_digest").execute({}, {} as never);
    expect(digest).toMatchObject({ status: "ok", data: { items: 1 } });
    await rs.advanceTimersByTimeAsync(0);
    expect(digests()).toEqual([]);
    rs.useRealTimers();
    s.stop();
  });

  it("ends nothing for a source a provider only left out", async () => {
    const catalog = { current: sources() };
    const s = setup({ catalogRef: catalog });
    await s.following().follow({ source: "github", target: "acme/widgets" });
    catalog.current = retired();
    await s.restore();
    expect(githubKeys(s).length).toBeGreaterThan(0);
    expect(s.said).toEqual([]);
    s.stop();
  });

  it("lets only a provider shipped with Rome retire a source", async () => {
    const catalog = { current: sources() };
    const s = setup({
      catalogRef: catalog,
      second: { services: [], watch: [], retires: [{ source: "gmail", label: "Gmail" }] },
    });
    await s.following().follow({ source: "gmail" });
    const all = sources();
    catalog.current = { ...all, watch: all.watch.filter((w) => w.service !== "gmail") };
    await s.restore();
    expect(guardianFollows(s).map((f) => [f.source, f.ended])).toEqual([["gmail", undefined]]);
    expect(s.said).toEqual([]);
    s.stop();
  });
});

describe("whether a source can be followed now", () => {
  it("is ready once the provider says so and its subscription check passes", async () => {
    const s = setup();
    expect(await s.following().sourceStatus("gmail")).toBe("ready");
    expect(await s.following().sourceStatus("nowhere")).toBe("none");
    s.stop();
  });

  it("waits while the subscription check fails, as when the mailbox cannot be notified yet", async () => {
    const s = setup({ refuse: "the gateway is not configured", refuseSource: "gmail" });
    expect(await s.following().sourceStatus("gmail")).toBe("waiting");
    s.stop();
  });

  it("waits while the source is not ready", async () => {
    const s = setup({ gmailStatus: "no_relay" });
    expect(await s.following().sourceStatus("gmail")).toBe("waiting");
    s.stop();
  });
});

it("cannot recreate a migrated owner's paused digest or bypass the new ledger through the legacy action", async () => {
  const s = setup();
  s.settings.set("conciergeBriefs", {
    version: 1,
    cutoff: Date.now(),
    owners: {
      guardian: {
        phase: "active",
        plan: {
          status: "ready",
          morning: { time: "09:00", enabled: false },
          evening: { time: "18:00", enabled: false },
        },
        old: [],
      },
    },
  });
  await s.following().follow({ source: "gmail" });
  await s.restore();
  expect([...s.routines.values()].some((row) => row.key?.startsWith("concierge-digest:"))).toBe(
    false,
  );
  const before = s.turns.length;
  await s.action("core:concierge_digest").execute({ owner: "guardian" }, {} as never);
  expect(s.turns.length).toBe(before);
  s.stop();
});

it("explicitly revokes a retired backlog permission without touching another owner's snapshot", async () => {
  const s = setup();
  s.settings.set("conciergeRetiredDelivery", {
    follows: [
      { source: "github", target: "acme/widgets", owner: "guardian" },
      { source: "github", target: "acme/widgets", owner: "visitor:ann" },
    ],
  });
  expect(await s.following().unfollow("github", "acme/widgets")).toMatchObject({ removed: true });
  expect(guardianFollows(s)).toEqual([]);
  expect(s.settings.get(FOLLOW_SETTINGS_KEY)).toMatchObject({
    "visitor:ann": { "github:acme/widgets": { ended: true } },
  });
  s.stop();
});

it("names on a follow row only the digest times that still run", async () => {
  const s = setup();
  s.calling.chat = "calendar";
  await s.following().follow({ source: "gmail" });
  s.calling.chat = null;
  const old = [...s.routines.values()].filter((row) => row.key?.startsWith("concierge-digest:"));
  const timing = async () =>
    (await s.following().followsIn!("calendar", GUARDIAN_OWNER)).map((r) => [
      r.digestTimes,
      r.nextAt,
    ]);
  // An owner who kept an older schedule: their digest routines still run, at
  // the times the routines say. One runs every week, which apps cannot call daily.
  const next = Date.now() + 3_600_000;
  const daily = old.find((row) => row.key === "concierge-digest:18:00")!;
  daily.trigger = { ...daily.trigger, localTime: "19:30", rrule: "FREQ=DAILY;INTERVAL=1" } as never;
  daily.nextRunAt = new Date(next);
  const weekly = old.find((row) => row.key === "concierge-digest:09:00")!;
  weekly.trigger = { ...weekly.trigger, rrule: "FREQ=WEEKLY;BYDAY=MO" } as never;
  weekly.nextRunAt = new Date(next - 60_000);
  s.settings.set("conciergeBriefs", {
    version: 1,
    cutoff: Date.now(),
    owners: {
      guardian: {
        phase: "legacy",
        plan: { status: "keep_legacy" },
        old: old.map((row) => ({ id: row.id, key: row.key, enabled: true, trigger: row.trigger })),
      },
    },
  });
  expect(await timing()).toEqual([[["19:30"], next]]);
  // The daily brief replaced the digest: its routines are gone, though the rules keep their times.
  for (const row of old) s.routines.delete(row.id);
  s.settings.set("conciergeBriefs", {
    version: 1,
    cutoff: Date.now(),
    owners: { guardian: { phase: "active", plan: { status: "ready" }, old: [] } },
  });
  expect((await s.following().list()).rules.digestTimes).toEqual(["09:00", "18:00"]);
  expect(await timing()).toEqual([[[], null]]);
  s.stop();
});

it("does not let source synchronization reenable or change a frozen custom legacy schedule", async () => {
  const s = setup();
  await s.following().follow({ source: "gmail" });
  const old = [...s.routines.values()].filter((row) => row.key?.startsWith("concierge-digest:"));
  for (const row of old) row.enabled = false;
  s.settings.set("conciergeBriefs", {
    version: 1,
    cutoff: Date.now(),
    owners: {
      guardian: {
        phase: "legacy",
        plan: { status: "keep_legacy" },
        old: old.map((row) => ({ id: row.id, key: row.key, enabled: false, trigger: row.trigger })),
      },
    },
  });
  await s.restore();
  expect(old.every((row) => !s.routines.get(row.id)?.enabled)).toBe(true);
  await expect(s.following().setRules({ digestTimes: ["07:00"] })).rejects.toThrow(
    "actual routines",
  );
  s.stop();
});

describe("always-on mail collector", () => {
  const MAIL_EVENT = "provider:event:gmail.gmail_new_gmail_message";
  const mailCatalog = () => {
    const catalog = sources();
    const mail = catalog.watch.find((w) => w.service === "gmail")!;
    mail.service = "google";
    mail.collection = "mail";
    return { ...catalog, watch: [mail] };
  };
  const mailEvent = (payload: EventData): Event => ({
    topic: MAIL_EVENT,
    id: String(payload.id),
    publisher: "connector",
    data: { emailAddress: "me@example.com", messageId: String(payload.id), ...payload },
    publishedAt: new Date(),
  });
  const mailConsumer = (s: ReturnType<typeof setup>) => s.consumers[0]!;

  it("takes mail without follows, stores it, and arms the watch, with no routine", async () => {
    const collected: string[] = [];
    const s = setup({
      catalog: mailCatalog(),
      collectMail: (_source, _account, event) => {
        collected.push(String(event.id));
        return "record";
      },
    });
    await s.restore();
    expect(keys(s)).toEqual([]);
    expect(
      s.calls.some(
        ([name, args]) =>
          name === "connector_watch_ensure" && args.source === "google" && !args.dryRun,
      ),
    ).toBe(true);
    // The types read are kept, for mail published after a restart.
    expect(s.settings.get("mailCollectionTopics")).toEqual([MAIL_EVENT]);
    const event = mailEvent({ keep: true, id: "email", kind: "new_mail" });
    expect(s.topics.has(event.topic)).toBe(true);
    expect(s.topics.has("provider:event:github.push")).toBe(false);
    expect(await mailConsumer(s)(event)).toBe("taken");
    expect(collected).toEqual(["email"]);
    // Delivered outside any action, so the connection's reads may wait for a worker.
    expect(s.queued).toEqual([
      "connector:connector_watch_sources",
      "connector:connector_watch_ensure",
      "connector:connector_watch_normalize",
    ]);
    expect(s.triaged).toEqual([]);
    s.stop();
  });

  it("reads the sources once to restore, so the mailbox and its follows go by the same answer", async () => {
    const s = setup({ catalog: mailCatalog(), collectMail: () => "record" });
    await s.following().follow({ source: "google" });
    s.calls.length = 0;
    await s.restore();
    expect(s.calls.map(([name]) => name)).toEqual([
      "connector_watch_sources",
      "connector_watch_ensure",
    ]);
    s.stop();
  });

  it("defers catch-up only for the source missing a subscription until discovery succeeds", async () => {
    const catalog = mailCatalog();
    const other = structuredClone(catalog.watch[0]!);
    other.service = "other";
    const otherTopic = "provider:event:other.mail";
    other.kinds[0]!.triggers[0]!.eventName = otherTopic;
    catalog.watch.push(other);
    const s = setup({ catalog, collectMail: () => "r" });
    const add = rs.spyOn(s.topics, "add").mockImplementationOnce(() => {
      throw new Error("Events stopped");
    });
    const ensured = () =>
      s.calls.filter(([name]) => name === "connector_watch_ensure").map(([, args]) => args.source);
    try {
      await s.restore();
      expect(add).toHaveBeenCalledWith(MAIL_EVENT);
      expect(s.settings.get("mailCollectionTopics")).toEqual([otherTopic]);
      expect(ensured()).toEqual(["other"]);
      await s.restore();
      expect(s.topics.has(MAIL_EVENT)).toBe(true);
      expect(ensured()).toContain("google");
    } finally {
      add.mockRestore();
      s.stop();
    }
  });

  it("normalizes mail once, hands it to each follow, and keeps collecting after unfollow", async () => {
    rs.useFakeTimers();
    const collected: string[] = [];
    const catalog = mailCatalog();
    const account = catalog.watch[0]!.account!;
    const s = setup({
      catalog,
      collectMail: (_source, _account, event) => {
        collected.push(String(event.id));
        return "record";
      },
    });
    await s.following().follow({ source: "google", target: account });
    await s.following().follow({ source: "google", target: account }, "visitor:other");
    expect(keys(s).filter((key) => !key?.startsWith("concierge-digest:"))).toEqual([]);
    // A follow routine of the mailbox from before is removed.
    s.routines.set("legacy-mail", {
      id: "legacy-mail",
      name: "Follow (Gmail)",
      key: "concierge-follow:google:" + account + ":legacy",
      trigger: { type: "event-bus", eventName: MAIL_EVENT },
      actionName: "core:concierge_follow_event",
      args: {},
      enabled: true,
      createdAt: new Date(),
    } as Routine);
    await s.restore();
    expect(s.routines.has("legacy-mail")).toBe(false);
    expect(s.kicks).toContain("core:mail");
    const before = s.calls.filter(([n]) => n === "connector_watch_normalize").length;
    expect(await mailConsumer(s)(mailEvent({ keep: true, id: "email", kind: "new_mail" }))).toBe(
      "taken",
    );
    expect(s.calls.filter(([n]) => n === "connector_watch_normalize")).toHaveLength(before + 1);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged.flat()).toEqual(["email", "email"]);
    await s.following().unfollow("google", account);
    expect(
      await mailConsumer(s)(mailEvent({ keep: true, id: "unfollowed", kind: "new_mail" })),
    ).toBe("taken");
    expect(collected).toEqual(["email", "unfollowed"]);
    s.stop();
    rs.useRealTimers();
  });

  it("tells mail held while its connection was broken once, after it is connected again", async () => {
    rs.useFakeTimers();
    const catalogRef = { current: mailCatalog() };
    const s = setup({ catalogRef, collectMail: () => "record" });
    await s.following().follow({ source: "google" });
    const working = catalogRef.current;
    const broken = mailCatalog();
    broken.watch[0]!.status = "not_connected";
    delete broken.watch[0]!.account;
    catalogRef.current = broken;
    await s.restore();
    const event = mailEvent({ keep: true, id: "held", kind: "new_mail" });
    expect(await mailConsumer(s)(event)).toBe("not_yet");
    await rs.advanceTimersByTimeAsync(60 * 60_000);
    expect(s.triaged).toEqual([]);

    catalogRef.current = working;
    const asked = s.kicks.length;
    await s.restore();
    // Connecting again asks for what waits at once, and a repeat adds nothing.
    expect(s.kicks.length).toBe(asked + 1);
    expect(await mailConsumer(s)(event)).toBe("taken");
    expect(await mailConsumer(s)(event)).toBe("taken");
    await rs.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.triaged).toEqual([["held"]]);
    expect(s.turns).toHaveLength(1);
    s.stop();
    rs.useRealTimers();
  });

  it("goes on with a mailbox followed in the older form, and leaves another mailbox's mail out", async () => {
    rs.useFakeTimers();
    const catalogRef = { current: mailCatalog() };
    const s = setup({ catalogRef, collectMail: () => "record" });
    s.settings.set("conciergeFollowing", {
      digestTimes: ["09:00", "18:00"],
      quietHours: null,
      follows: [
        {
          source: "google",
          target: "me@example.com",
          account: "me@example.com",
          kinds: ["new_mail"],
          options: {},
          preference: "Not CI mail.",
          chat: "calendar",
          owner: "guardian",
          createdAt: 1,
        },
      ],
    });
    await mailConsumer(s)(mailEvent({ keep: true, id: "m1", kind: "new_mail" }));
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual(["calendar"]);
    expect(JSON.parse(s.prompts[0]!.split("\n\n")[2]!).follows).toEqual([
      {
        source: "google",
        target: "me@example.com",
        options: ["Mail sent to: Me, or with me in cc"],
        preference: "Not CI mail.",
      },
    ]);

    // Connecting another mailbox tells nothing of it until it is followed, which keeps the words.
    catalogRef.current = mailCatalog();
    catalogRef.current.watch[0]!.account = "new@example.com";
    await s.restore();
    const other = (id: string) =>
      mailEvent({ keep: true, id, kind: "new_mail", emailAddress: "new@example.com" });
    await mailConsumer(s)(other("n1"));
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["m1"]]);
    expect(await s.following().follow({ source: "google" })).toMatchObject({
      target: "new@example.com",
      preference: "Not CI mail.",
      chat: { id: "calendar" },
    });
    await mailConsumer(s)(other("n2"));
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["m1"], ["n2"]]);

    // Their own words take the place of the default line, which they may contradict.
    await s.following().configure({ source: "google", preference: "Only mail to me, not cc." });
    await mailConsumer(s)(other("n3"));
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(JSON.parse(s.prompts[2]!.split("\n\n")[2]!).follows).toEqual([
      {
        source: "google",
        target: "new@example.com",
        options: [],
        preference: "Only mail to me, not cc.",
      },
    ]);
    s.stop();
    rs.useRealTimers();
  });

  it("changes and unfollows mailboxes followed in the older form", async () => {
    const catalogRef = { current: mailCatalog() };
    const s = setup({ catalogRef, collectMail: () => "record" });
    const older = (target: string, createdAt: number) => ({
      source: "google",
      target,
      account: target,
      kinds: ["new_mail"],
      options: { recipients: "to" },
      preference: "x".repeat(500),
      chat: null,
      owner: "guardian",
      createdAt,
    });
    s.settings.set("conciergeFollowing", {
      follows: [older("old@example.com", 1), older("me@example.com", 2)],
    });
    // The options made the words longer than a person may write, and they come back unchanged.
    const { preference } = (await s.core.store.read()).follows.guardian!.google!;
    expect(preference!.length).toBeGreaterThan(500);
    expect(
      await s.following().configure({ source: "google", preference, delivery: { now: false } }),
    ).toMatchObject({ preference, delivery: { now: false, digest: true } });
    await expect(
      s.following().configure({ source: "google", preference: `${preference}!` }),
    ).rejects.toThrow("at most 500");

    // With no mailbox named, the connected one goes, whichever of the two it is.
    const both = s.settings.get(FOLLOW_SETTINGS_KEY);
    catalogRef.current.watch[0]!.account = "old@example.com";
    await s.restore();
    expect(await s.following().unfollow("google", "")).toMatchObject({ removed: true });
    expect(guardianFollows(s)).toMatchObject([{ target: "me@example.com" }]);

    // The one left under its address goes on for the mailbox connected next.
    s.settings.set(FOLLOW_SETTINGS_KEY, both);
    await s.following().configure({
      source: "google",
      preference: "Only my landlord.",
      delivery: { now: false },
    });
    expect(await s.following().unfollow("google", "me@example.com")).toMatchObject({
      removed: true,
    });
    catalogRef.current.watch[0]!.account = "third@example.com";
    await s.restore();
    expect(await s.following().follow({ source: "google" })).toMatchObject({
      target: "third@example.com",
      preference: "Only my landlord.",
      delivery: { now: false, digest: true },
    });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    expect(guardian!.google!.target).toBe("third@example.com");
    expect(guardian!["google:old@example.com"]!.ended).toBe(true);

    expect(await s.following().unfollow("google", "")).toMatchObject({ removed: true });
    expect(guardianFollows(s)).toEqual([]);
    s.stop();
  });

  it("still delivers what a mailbox is owed as its follow said, after another one is followed", async () => {
    rs.useFakeTimers();
    const catalogRef = { current: mailCatalog() };
    const s = setup({ catalogRef, collectMail: () => "record" });
    const connect = async (account: string) => {
      catalogRef.current = mailCatalog();
      catalogRef.current.watch[0]!.account = account;
      await s.restore();
      await s.following().follow({ source: "google" });
    };
    const mail = (id: string, emailAddress: string) =>
      mailConsumer(s)(mailEvent({ keep: true, id, kind: "new_mail", emailAddress }));
    await s.following().follow({ source: "google", chatId: "calendar" });
    await mail("a1", "me@example.com");
    await connect("new@example.com");
    // Nothing new is taken for the mailbox before.
    const late = { id: "google:a2", kind: "New mail", target: "me@example.com" };
    expect(await s.core.send("google", [late])).toBe(0);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["a1"]]);
    expect(s.turnChats).toEqual(["calendar"]);

    // Back to it, it is followed again.
    await connect("me@example.com");
    await mail("a3", "me@example.com");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["a1"], ["a3"]]);
    expect(guardianFollows(s).filter((follow) => !follow.ended)).toMatchObject([
      { source: "google", target: "me@example.com", chat: "calendar" },
    ]);
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(1);
    expect(await s.following().restoreToChat("calendar", null, GUARDIAN_OWNER, true)).toBe(1);
    s.stop();
  });

  it("has no options for a collected source, and turns it off by its kind", async () => {
    const s = setup({ catalog: mailCatalog(), collectMail: () => "record" });
    await s.following().follow({ source: "google" });
    await expect(
      s.following().configure({ source: "google", options: { recipients: "to" } }),
    ).rejects.toThrow('google has no option "recipients"');
    expect(
      await s.following().configure({ source: "google", kinds: { new_mail: false } }),
    ).toMatchObject({ state: "off" });
    s.stop();
  });

  describe("a restart before triage", () => {
    beforeEach(() => {
      rs.useFakeTimers();
    });
    afterEach(() => {
      rs.useRealTimers();
    });
    const options = {
      catalog: mailCatalog(),
      collectMail: () => "record",
      triage: { noise: "ignore" as const },
    };
    const deliver = (s: ReturnType<typeof setup>, id: string) =>
      mailConsumer(s)(mailEvent({ keep: true, id, kind: "new_mail" }));

    it("tells the mail once, after the boot delay", async () => {
      const before = setup(options);
      await before.following().follow({ source: "google" });
      expect(await deliver(before, "m1")).toBe("taken");
      await rs.advanceTimersByTimeAsync(4 * 60_000);
      before.crash();

      const s = setup({ ...options, after: before });
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(before.triaged).toEqual([]);
      expect(s.triaged).toEqual([["m1"]]);
      expect(s.turns.join().match(/line for m1/g)).toHaveLength(1);
      // Nothing is told again by the next batch or the next restart.
      s.crash();
      const third = setup({ ...options, after: before });
      await rs.advanceTimersByTimeAsync(30 * 60_000);
      expect(third.triaged).toEqual([]);
      expect(third.turns).toEqual([]);
      third.stop();
    });

    it("triages again a batch whose run the restart cut off, and stores it once", async () => {
      const before = setup({ ...options, triageHeld: new Promise(() => {}) });
      await before.following().follow({ source: "google" });
      await deliver(before, "m1");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(before.triaged).toEqual([["m1"]]);
      expect(await before.items.owedToDigest()).toEqual([]);
      before.crash();

      const s = setup({ ...options, after: before });
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["m1"]]);
      expect((await s.items.owedToDigest()).map((item) => item.eventId)).toEqual(["m1"]);
      s.stop();
    });

    it("triages again a batch whose model the shutdown closed", async () => {
      let closeModel = (_: Error) => {};
      const before = setup({
        ...options,
        triageHeld: new Promise((_, reject) => {
          closeModel = reject;
        }),
      });
      await before.following().follow({ source: "google" });
      await deliver(before, "m1");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      before.crash();
      closeModel(new Error("Rome is shutting down"));
      await rs.advanceTimersByTimeAsync(0);
      expect(await before.items.owedToDigest()).toEqual([]);

      const s = setup({ ...options, after: before });
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["m1"]]);
      expect(s.turns.join().match(/line for m1/g)).toHaveLength(1);
      s.stop();
    });

    it("forgets an ignored mail after 30 days, even when nothing else came", async () => {
      const s = setup(options);
      await s.following().follow({ source: "google" });
      await deliver(s, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      await rs.advanceTimersByTimeAsync(29 * DAY);
      await deliver(s, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["noise"]]);
      await rs.advanceTimersByTimeAsync(DAY);
      await deliver(s, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["noise"], ["noise"]]);
      s.stop();
    });

    it("takes a mail delivered again after it, told, ignored or still waiting, without triaging it twice", async () => {
      const before = setup(options);
      await before.following().follow({ source: "google" });
      await deliver(before, "told");
      await deliver(before, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      await deliver(before, "waiting");
      before.crash();

      const s = setup({ ...options, after: before });
      for (const id of ["told", "noise", "waiting"]) expect(await deliver(s, id)).toBe("taken");
      await rs.advanceTimersByTimeAsync(10 * 60_000);
      expect(s.triaged).toEqual([["waiting"]]);
      expect(s.turns).toHaveLength(1);
      // A triaged event keeps its id, never its text.
      expect(
        s.testDb.db
          .select()
          .from(conciergeFollowInbox)
          .all()
          .map((row) => [row.eventId, row.event]),
      ).toEqual([
        ["told", null],
        ["noise", null],
        ["waiting", null],
      ]);
      s.stop();
    });
  });

  it("collects while the connection cannot say which mailbox it reads", async () => {
    const collected: string[] = [];
    const catalogRef = { current: mailCatalog() };
    const s = setup({
      catalogRef,
      collectMail: (_s, account, event) => {
        collected.push(`${account}:${String(event.id)}`);
        return "record";
      },
    });
    await s.restore();
    catalogRef.current = {
      ...catalogRef.current,
      watch: catalogRef.current.watch.map((w) => ({
        ...w,
        status: "error" as const,
        account: undefined,
      })),
    };
    await s.restore();
    expect(await mailConsumer(s)(mailEvent({ keep: true, id: "unknown", kind: "new_mail" }))).toBe(
      "taken",
    );
    expect(collected).toEqual(["me@example.com:unknown"]);
    s.stop();
  });

  it("throws when the metadata is not stored, so the mail comes again, and tells no follow before", async () => {
    rs.useFakeTimers();
    const catalog = mailCatalog();
    const account = catalog.watch[0]!.account!;
    const s = setup({
      catalog,
      collectMail: () => {
        throw new Error("disk busy");
      },
    });
    await s.following().follow({ source: "google", target: account });
    await expect(
      mailConsumer(s)(mailEvent({ keep: true, id: "not-stored", kind: "new_mail" })),
    ).rejects.toThrow("disk busy");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged.flat()).toEqual([]);
    s.stop();
    rs.useRealTimers();
  });

  it("answers by what the connection says of the mail", async () => {
    const s = setup({ catalog: mailCatalog(), collectMail: () => "record" });
    const handle = (payload: EventData) => mailConsumer(s)(mailEvent({ id: "m", ...payload }));
    // Dropped by the connection: spam, a draft, another mailbox's mail.
    expect(await handle({ keep: false })).toBe("rejected");
    // The sources had not been read: that read, too, may wait for a worker.
    expect(s.queued).toEqual([
      "connector:connector_watch_sources",
      "connector:connector_watch_normalize",
    ]);
    expect(
      await handle({ failWith: "Gmail message could not be read: gmail_connection_broken: x" }),
    ).toBe("not_yet");
    expect(
      await handle({ failWith: "Gmail message could not be read: gmail_not_connected: x" }),
    ).toBe("not_yet");
    await expect(handle({ failWith: "Gmail answered 503" })).rejects.toThrow("503");
    // As the action engine does when the connection's action throws.
    expect(
      await handle({ throwWith: "Gmail message could not be read: gmail_not_connected: x" }),
    ).toBe("not_yet");
    await expect(handle({ throwWith: "Gmail answered 503" })).rejects.toThrow("503");
    s.stop();
  });

  it("keeps ID-only custom mail until reconnection supplies the account", async () => {
    const catalog = mailCatalog();
    const source = catalog.watch[0]!;
    const account = source.account;
    source.status = "not_connected";
    delete source.account;
    const s = setup({ catalog, collectMail: () => "record" });
    try {
      const event = mailEvent({ mailboxId: "stable", keep: true, id: "m", kind: "new_mail" });
      delete event.data.emailAddress;
      expect(await mailConsumer(s)(event)).toBe("not_yet");
      expect(s.calls.some(([name]) => name === "connector_watch_normalize")).toBe(false);
      source.status = "error";
      await s.restore();
      expect(await mailConsumer(s)(event)).toBe("not_yet");
      source.status = "ready";
      source.account = account;
      await s.restore();
      expect(await mailConsumer(s)(event)).toBe("taken");
    } finally {
      s.stop();
    }
  });

  it("holds mail while the mailbox is not connected, reading nothing", async () => {
    const catalog = mailCatalog();
    catalog.watch[0]!.status = "not_connected";
    const s = setup({ catalog, collectMail: () => "record" });
    expect(await mailConsumer(s)(mailEvent({ keep: true, id: "m", kind: "new_mail" }))).toBe(
      "not_yet",
    );
    expect(s.calls.some(([n]) => n === "connector_watch_normalize")).toBe(false);
    s.stop();
  });

  it("drops mail an earlier connection was owed", async () => {
    const s = setup({ catalog: mailCatalog(), collectMail: () => null });
    expect(await mailConsumer(s)(mailEvent({ keep: true, id: "m", kind: "new_mail" }))).toBe(
      "rejected",
    );
    s.stop();
  });

  it("leaves mail to the consumer when an old mail follow routine fires", async () => {
    const catalog = mailCatalog();
    const account = catalog.watch[0]!.account!;
    const s = setup({ catalog, collectMail: () => "record" });
    await s.following().follow({ source: "google", target: account });
    const outcome = await s.action("core:concierge_follow_event").execute({
      source: "google",
      target: account,
      eventName: MAIL_EVENT,
      __triggerPayload: { keep: true, id: "email", kind: "new_mail" },
    });
    expect(outcome).toMatchObject({ status: "ok", data: { ignored: expect.any(String) } });
    expect(s.calls.some(([n]) => n === "connector_watch_normalize")).toBe(false);
    s.stop();
  });

  it("does not let third-party collection claims arm unsolicited watches", async () => {
    const catalog = mailCatalog();
    const account = catalog.watch[0]!.account!;
    const s = setup({ catalog, firstParty: false, collectMail: () => "record" });
    await s.restore();
    expect(s.calls.some(([name]) => name === "connector_watch_ensure")).toBe(false);
    expect(s.topics.has(MAIL_EVENT)).toBe(false);
    await s.following().follow({ source: "google", target: account });
    expect(keys(s).some((key) => key?.startsWith("concierge-follow:google:"))).toBe(true);
    s.stop();
  });
});

/** What a source in core, such as the phone's calendar, needs: no service, connection or mail is set up. */
describe("a source that core sends from", () => {
  beforeEach(() => {
    rs.useFakeTimers();
  });
  afterEach(() => {
    rs.useRealTimers();
  });
  const NOTHING: ProviderSources = { services: [], watch: [] };
  const start = async (
    options: Parameters<typeof setup>[0] = {},
    first = { now: true, digest: true },
  ) => {
    const s = setup({ catalog: NOTHING, ...options });
    await s.core.register("calendar", "Calendar", first);
    return s;
  };
  const meeting = (at: string): FollowItem => ({
    id: `calendar:standup:${at}`,
    kind: "Event moved",
    title: `Standup, ${at}`,
  });
  const batch = () => rs.advanceTimersByTimeAsync(5 * 60_000);

  it("is told as it asks at first, and as the guardian says after that", async () => {
    const before = await start({}, { now: false, digest: true });
    expect(await before.core.send("calendar", [meeting("10:00")])).toBe(1);
    await batch();
    expect(before.triaged).toEqual([["calendar:standup:10:00"]]);
    // In the digest only: no turn of its own.
    expect(before.turns).toEqual([]);
    expect(await before.items.owedToDigest()).toHaveLength(1);

    const own = async (s: ReturnType<typeof setup>) =>
      (
        (await s.action("core:concierge_following_list").execute({}, {} as never)) as {
          data: { own?: unknown[] };
        }
      ).data.own;
    expect(await own(before)).toMatchObject([
      { source: "calendar", label: "Calendar", on: true, now: false, digest: true },
    ]);
    await before.following().configure({ source: "calendar", preference: "Only with others." });
    await before.following().unfollow("calendar", "");
    before.crash();

    // Turned off stays off across a boot, and on again keeps the words.
    const s = await start({ after: before }, { now: false, digest: true });
    expect(await s.core.send("calendar", [meeting("11:00")])).toBe(0);
    expect(await s.following().follow({ source: "calendar" })).toMatchObject({
      state: "active",
      preference: "Only with others.",
      delivery: { now: false, digest: true },
    });
    expect(await s.core.send("calendar", [meeting("11:00")])).toBe(1);
    s.stop();
  });

  it("is the guardian's alone", async () => {
    const s = await start();
    await expect(s.following().follow({ source: "calendar" }, "visitor:ann")).rejects.toThrow(
      /cannot follow "calendar"/,
    );
    expect(await s.following().ownSources("visitor:ann")).toEqual([]);
    // A setting they have by that name, from a service Rome had, takes nothing either.
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    s.settings.set(FOLLOW_SETTINGS_KEY, { guardian, "visitor:ann": guardian });
    expect(await s.core.send("calendar", [meeting("10:00")])).toBe(1);
    expect(await s.core.send("calendar", [meeting("10:00")], "visitor:ann")).toBe(0);
    s.stop();
  });

  it("goes on when a provider retires a source of the same name", async () => {
    const retires = [{ source: "calendar", label: "Old calendar" }];
    const s = await start({ catalog: { ...NOTHING, retires } });
    await s.restore();
    expect(s.said).toEqual([]);
    expect(await s.core.send("calendar", [meeting("10:00")])).toBe(1);
    s.stop();
  });
});
