import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { ConciergeWatchCapability } from "@rome/api-types/concierge";
import type { Action } from "../apps/actions/types.js";
import type { AgentRunnerInterface } from "../core/types.js";
import { ConciergeBriefsRepository } from "../db/repositories/concierge-briefs.js";
import { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import { conciergeFollowInbox, conciergeFollowItems } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { type FollowingDeps, type FollowItem, startFollowing } from "./following.js";
import { FOLLOW_SETTINGS_KEY, type FollowSetting, type FollowSettings } from "./follow-settings.js";
import {
  type ConciergeFollowing,
  type ServiceFollowsDeps,
  startServiceFollows,
  validateRulesChange,
} from "./service-follows.js";
import type { ConnectionView } from "../api/routes/connections.js";
import { GUARDIAN_OWNER } from "../webchat/owner.js";
import { mainChatIdOf } from "./main-chat.js";
import type { ConciergeService } from "./service.js";
import { createComposioServices } from "./composio-services.js";
import { createWatchSources } from "./watch-sources.js";
import type { MailSource, MailStatus } from "./watch-sources.js";

const DAY = 24 * 60 * 60_000;

/** The addresses of the connected mailboxes. */
const ME = "me@example.com";
const WORK = "me@work.example";
const ready = (account = ME): MailStatus => ({ status: "ready", account });
const NOT_CONNECTED: MailStatus = {
  status: "not_connected",
  reason: "Gmail is not connected.",
};

/** Rome's connections as `GET /connections` lists them, trimmed to what the merge reads. */
const connectionViews = (): ConnectionView[] =>
  [
    {
      id: "c1",
      connectionKind: "google",
      label: "google",
      kindLabel: "Gmail",
      state: "working",
      display: { google: { displayName: null, handle: null, email: ME, avatarUrl: null } },
      account: null,
      connect: { url: "https://cloud/oauth/google", available: true, unavailableReason: null },
      capabilities: {
        chat: { state: "unsupported" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
    },
    {
      id: "c2",
      connectionKind: "microsoft",
      label: "microsoft",
      kindLabel: "Outlook",
      state: "working",
      display: { microsoft: { displayName: null, handle: null, email: WORK, avatarUrl: null } },
      account: null,
      connect: { url: "https://cloud/oauth/microsoft", available: true, unavailableReason: null },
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

function setup(
  options: {
    /** Why no mailbox's watch can start. */
    refuse?: string;
    /** Triage's decision per event id; important when not named. */
    triage?: Record<string, "important" | "digest" | "ignore">;
    triageLine?: string;
    triageUncertain?: string[];
    triageMissing?: string[];
    triageFails?: boolean;
    /** Holds every read of the mailboxes until it settles, as a slow service does. */
    sourcesHeld?: Promise<void>;
    /** The guardian's language setting. */
    language?: string;
    /** What Gmail says of its mailbox now: a test may change it. */
    mailbox?: { current: MailStatus; address?: string };
    /** A second Gmail mailbox, connected as `c3`, while it says something. */
    second?: { current?: MailStatus; address?: string };
    /** The run before a restart, stopped with `crash`: this one starts on its database and settings. */
    after?: { testDb: TestDb; settings: Map<string, unknown> };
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
  /** The chat whose turn calls the follow actions. */
  const calling = { chat: null as string | null };
  /** Chats on a connection where the Concierge answers, such as a Discord channel. */
  const connectionChats = new Map<
    string,
    { id: string; channel: string; threadId: string; name: string }
  >();
  /** The chat each Concierge turn ran in, in order. */
  const turnChats: string[] = [];
  const settings = options.after?.settings ?? new Map<string, unknown>();
  const actions: Action[] = [];
  const calls: [string, Record<string, unknown>][] = [];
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
  const movedZones: Array<[string, string]> = [];
  const settingsStore = {
    get: (async (key: string) => settings.get(key) ?? null) as FollowingDeps["settings"]["get"],
    set: async (key: string, value: unknown) => void settings.set(key, value),
  };
  const mailbox = options.mailbox ?? { current: ready() };
  const mailSource = (
    kind: MailSource["kind"],
    label: string,
    status: () => MailStatus,
    more: Pick<MailSource, "connectionId" | "address"> = {},
  ) => ({
    kind,
    label,
    ...more,
    status: async () => {
      calls.push(["mail_status", { source: kind }]);
      await options.sourcesHeld;
      return status();
    },
    ensure: async (dryRun: boolean) => {
      calls.push(["mail_ensure", { source: kind, dryRun }]);
      return options.refuse
        ? { ok: false as const, error: options.refuse }
        : { ok: true as const, subscription: dryRun ? "inactive" : "created" };
    },
  });
  const deps: FollowingDeps & Pick<ServiceFollowsDeps, "actions"> = {
    timezoneMoved: async (owner, timezone) => void movedZones.push([owner, timezone]),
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
    language: async () => options.language ?? null,
    sayAsRome: async (chatId: string, part: unknown) => {
      said.push([chatId, part]);
      return `said-${said.length}`;
    },
  } as unknown as ConciergeService;
  const core = startFollowing(service, deps);
  const serviceFollows = startServiceFollows(service, core, {
    actions: deps.actions,
    sources: createWatchSources(() => [
      mailSource("google", "Gmail", () => mailbox.current, {
        connectionId: "c1",
        address: options.mailbox?.address,
      }),
      ...(options.second?.current
        ? [
            mailSource("google", "Gmail", () => options.second!.current!, {
              connectionId: "c3",
              address: options.second.address,
            }),
          ]
        : []),
      mailSource("microsoft", "Outlook", () => ready(WORK), { connectionId: "c2" }),
    ]),
    composio: createComposioServices({
      services: [
        {
          toolkit: "linear",
          name: "Linear",
          glyph: "linear",
          offered: true,
          usedThroughComposio: true,
        },
      ],
      accounts: async () => ({
        ready: true,
        accounts: [{ toolkit: "linear", status: "ACTIVE" }],
      }),
      usable: () => true,
    }),
    connections: async () => {
      const [gmail, ...others] = connectionViews();
      return [gmail!, ...(options.second?.current ? [{ ...gmail!, id: "c3" }] : []), ...others];
    },
    callingChat: () => calling.chat,
  });
  const stop = () => {
    serviceFollows.stop();
    core.stop();
  };
  const action = (name: string) => actions.find((a) => a.config.name === name)!;
  return {
    service,
    movedZones,
    core,
    calls,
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
    items,
    liveChats,
    connectionChats,
    chatOwners,
    calling,
    turnChats,
    said,
    following: () => following!,
    /** What runs after boot, every six hours and when a mailbox changes. */
    refresh: serviceFollows.refresh,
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
    ...setting,
  }));

/** What triage kept and nothing delivered for good, oldest first. */
const undelivered = async (s: Pick<ReturnType<typeof setup>, "testDb">, owner = GUARDIAN_OWNER) =>
  s.testDb.db
    .select()
    .from(conciergeFollowItems)
    .where(and(eq(conciergeFollowItems.ownerKey, owner), isNull(conciergeFollowItems.digestedAt)))
    .orderBy(asc(conciergeFollowItems.createdAt));

/** Sends one event of a mailbox to Following, as the mail collector does. */
const fire = (
  s: Pick<ReturnType<typeof setup>, "core">,
  id: string,
  { source = "google", ...more }: Partial<FollowItem> & { source?: MailSource["kind"] } = {},
) => {
  const target = source === "google" ? ME : WORK;
  return s.core.send(source, [
    { id, kind: "New mail", title: "Fix it", target, account: target, ...more },
  ]);
};

describe("following_list", () => {
  it("returns every service with its state and follows, and the rules, in one structure", async () => {
    const s = setup();
    await s.following().follow({ source: "google" });
    const list = await s.following().list();
    expect(list.rules).toEqual({ quietHours: null });
    // Every service, unfiltered, watchable first, in the connection model's words.
    expect(
      list.connectors.map((x) => [x.service, x.origin, x.state, x.capabilities.watch.state]),
    ).toEqual([
      ["google", "connection", "working", "unlocked"],
      ["microsoft", "connection", "working", "unlocked"],
      ["telegram_user", "connection", null, "unsupported"],
      ["linear", "composio", "working", "unsupported"],
    ]);
    const [gmail, , telegram, linear] = list.connectors;
    expect(gmail?.account).toBe(ME);
    expect(gmail?.connect).toBeNull();
    // Each mark's PNG, where this instance has one.
    expect(gmail?.icon).toBe("brand:google");
    expect(gmail?.iconUrl).toMatch(/^\/service-icons\/brand-google\.png\?v=[0-9a-f]{12}$/);
    expect(linear?.icon).toBe("glyph:linear");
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
    expect(linear?.capabilities.act).toEqual({ state: "unlocked" });
    expect(watchIn(list, "google")).toEqual({
      state: "unlocked",
      account: ME,
      target: null,
      kinds: [{ kind: "new_mail", label: "New mail", default: true }],
      options: [],
      follows: [
        {
          target: ME,
          state: "active",
          kinds: [{ kind: "new_mail", on: true }],
          options: {},
          preference: null,
          delivery: { now: true, digest: true },
          chat: { id: "concierge", name: "Concierge", main: true },
        },
      ],
    });
    s.stop();
  });

  it("says what keeps a mailbox from being followed", async () => {
    const mailbox: { current: MailStatus } = { current: NOT_CONNECTED };
    const s = setup({ mailbox });
    expect(watchIn(await s.following().list(), "google")).toMatchObject({ state: "needs-auth" });
    mailbox.current = { status: "no_relay", reason: "No relay mailbox." };
    expect(watchIn(await s.following().list(), "google")).toMatchObject({
      state: "unlocked",
      degradation: { reason: "No relay mailbox." },
    });
    s.stop();
  });
});

describe("follow", () => {
  it("checks first, then starts the mailbox's watch", async () => {
    const s = setup();
    const follow = await s.following().follow({
      source: "google",
      preference: "Only mail about invoices.",
    });
    expect(s.calls.filter(([name]) => name === "mail_ensure")).toEqual([
      ["mail_ensure", { source: "google", dryRun: true }],
      ["mail_ensure", { source: "google", dryRun: false }],
    ]);
    expect(follow).toMatchObject({ target: ME, preference: "Only mail about invoices." });
    s.stop();
  });

  it("follows the connected mailbox with no target, and refuses another one", async () => {
    const s = setup();
    expect((await s.following().follow({ source: "google" })).target).toBe(ME);
    await expect(
      s.following().follow({ source: "google", target: "boss@example.com" }),
    ).rejects.toThrow(/connected to Rome, me@example.com, not boss@example.com/);
    s.stop();
  });

  it("follows Rome's own Gmail when asked by the name Composio's had", async () => {
    const s = setup();
    await s.following().follow({ source: "gmail" });
    expect(guardianFollows(s).map((f) => [f.source, f.target])).toEqual([["google", ME]]);
    s.stop();
  });

  it("says what a source needs, and leaves nothing behind on a refusal", async () => {
    const s = setup({
      refuse: "Google refused to announce new mail",
      mailbox: { current: NOT_CONNECTED },
    });
    await expect(s.following().follow({ source: "github" })).rejects.toThrow(
      'Rome cannot follow "github". Sources that can be followed: google, microsoft.',
    );
    await expect(s.following().follow({ source: "google" })).rejects.toThrow(
      "Gmail cannot be followed now: Gmail is not connected.",
    );
    await expect(s.following().follow({ source: "microsoft" })).rejects.toThrow(
      "Google refused to announce new mail",
    );
    expect(s.settings.size).toBe(0);
    s.stop();
  });

  it("refuses kinds and options a mailbox does not have", async () => {
    const s = setup();
    await expect(
      s.following().follow({ source: "google", kinds: { pushes: true } }),
    ).rejects.toThrow('google has no kind "pushes". Its kinds: new_mail.');
    await expect(
      s.following().follow({ source: "google", options: { recipients: "to" } }),
    ).rejects.toThrow('google has no option "recipients". Say it in preference.');
    s.stop();
  });
});

describe("configure and unfollow", () => {
  it("turns a follow off and on by its kind, and changes the preference", async () => {
    const s = setup();
    await s.following().follow({ source: "google" });
    expect(
      await s.following().configure({
        source: "google",
        kinds: { new_mail: false },
        preference: "Skip newsletters",
      }),
    ).toMatchObject({
      state: "off",
      kinds: [{ kind: "new_mail", on: false }],
      preference: "Skip newsletters",
    });
    expect(await fire(s, "m1")).toBe(0);
    s.calls.length = 0;
    // On again, its mailbox's watch is started again.
    expect(
      await s.following().configure({ source: "google", kinds: { new_mail: true } }),
    ).toMatchObject({ state: "active", preference: "Skip newsletters" });
    expect(s.calls).toContainEqual(["mail_ensure", { source: "google", dryRun: false }]);
    expect(await fire(s, "m1")).toBe(1);
    expect(await s.following().configure({ source: "microsoft" })).toBeNull();
    s.stop();
  });

  it("keeps both of two follows started at once", async () => {
    const s = setup();
    // Without taking turns, both read the setting before either writes it back.
    await Promise.all([
      s.following().follow({ source: "google" }),
      s.following().follow({ source: "microsoft" }),
    ]);
    expect(
      guardianFollows(s)
        .map((f) => f.target)
        .sort(),
    ).toEqual([ME, WORK].sort());
    s.stop();
  });

  it("keeps a follow and a rules change made at once", async () => {
    const s = setup();
    await Promise.all([
      s.following().follow({ source: "google" }),
      s.following().setRules({ quietHours: { start: "22:00", end: "08:00" } }),
    ]);
    const list = await s.following().list();
    expect(list.rules.quietHours).toEqual({ start: "22:00", end: "08:00" });
    expect(watchIn(list, "google")?.follows?.map((f) => f.target)).toEqual([ME]);
    s.stop();
  });

  it("unfollows once", async () => {
    const s = setup();
    await s.following().follow({ source: "google" });
    expect(await s.following().unfollow("google", "")).toEqual({ removed: true });
    expect(watchIn(await s.following().list(), "google")?.follows).toEqual([]);
    expect(await s.following().unfollow("google", "")).toEqual({ removed: false });
    s.stop();
  });

  it("keeps the rules with defaults, and refuses rules out of bounds", async () => {
    const s = setup();
    await s.following().setRules({ quietHours: { start: "22:00", end: "08:00" } });
    expect(await s.following().rules()).toEqual({
      quietHours: { start: "22:00", end: "08:00" },
    });
    expect(() => validateRulesChange({ quietHours: { start: "7:00", end: "08:00" } })).toThrow(
      /HH:mm/,
    );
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
    ]) {
      expect(s.action(name).config.visibility).toBe("explicit");
    }
  });

  it("follow and configure take the names the list gives, and answer errors as text", async () => {
    const s = setup();
    expect(
      await s.action("core:concierge_follow").execute({ source: "slack" }, {} as never),
    ).toMatchObject({
      status: "error",
      error: expect.stringContaining('Rome cannot follow "slack"'),
    });
    expect(
      await s
        .action("core:concierge_follow")
        .execute({ source: "google", kinds: { new_mail: true } }, {} as never),
    ).toMatchObject({ status: "ok", data: { target: ME } });
    const configure = s.action("core:concierge_following_configure");
    expect(
      await configure.execute(
        {
          source: "google",
          kinds: { new_mail: false },
          quietHours: { start: "22:00", end: "08:00" },
        },
        {} as never,
      ),
    ).toMatchObject({
      status: "ok",
      data: {
        rules: { quietHours: { start: "22:00", end: "08:00" } },
        follow: { target: ME, state: "off" },
      },
    });
    expect(await configure.execute({}, {} as never)).toMatchObject({ status: "error" });
    s.stop();
  });
});

describe("the follow pipeline", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("batches for five minutes, triages, tells important items and stores the others", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest", e3: "ignore" } });
    await s.following().follow({ source: "google", preference: "Billing only" });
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
    // Both kept items are stored: the important one the Concierge had, and e2.
    expect((await undelivered(s)).map((i) => i.eventId)).toEqual(["e1", "e2"]);
    // A repeat of a stored event is not triaged again.
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toHaveLength(1);
    s.stop();
  });

  it("triages a large batch in runs of 50 and omits nothing", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({ source: "google" });
    for (let i = 0; i < 120; i++) await fire(s, `e${i}`);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged.map((run) => run.length)).toEqual([50, 50, 20]);
    s.stop();
  });

  it("gives the triage the guardian's preference and each event whole, with only clean labels", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({ source: "google", preference: "Billing only" });
    // What the guardian did, and how an event is addressed, are triage's to weigh.
    await fire(s, "own", { byYou: true, addressedTo: "other", labels: ["inbox", "Bad Label!"] });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["own"]]);
    const [prompt] = s.prompts;
    expect(prompt).toContain('"preference": "Billing only"');
    expect(prompt).toContain('"kind": "New mail"');
    expect(prompt).toContain('"byYou": true');
    expect(prompt).toContain('"addressedTo": "other"');
    expect(prompt).toContain('"inbox"');
    expect(prompt).not.toContain("Bad Label");
    s.stop();
  });

  it("marks nothing when the Concierge's turn does not run to its end, and tries again", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({ source: "google" });
    s.turnFails.on = true;
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    // The important turn failed: e1 is still owed to the Concierge.
    expect(s.turns).toHaveLength(1);
    expect((await s.items.owedToConcierge()).map((i) => i.eventId)).toEqual(["e1"]);
    expect((await undelivered(s)).map((i) => i.eventId)).toEqual(["e1", "e2"]);
    // Once turns run again, the retry delivers e1.
    s.turnFails.on = false;
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(await s.items.owedToConcierge()).toEqual([]);
    expect(s.turns.at(-1)).toContain("line for e1");
    s.stop();
  });

  it("labels an important turn's input and replies, and pushes with an alert", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({ source: "google" });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.inputLabels).toEqual(["Following · important (1)"]);
    // The replies are labelled with where the turn came from.
    expect(s.inputSources).toEqual([{ type: "following", name: expect.any(String) }]);
    expect(s.pushLevels).toEqual(["active"]);
    s.stop();
  });

  it("sends no alert for mail that a brief told before triage kept it", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({ source: "google" });
    await fire(s, "e1");
    await fire(s, "e2");
    const briefs = new ConciergeBriefsRepository(s.testDb.db);
    const at = new Date();
    const lease = (await briefs.reserve(
      { runKey: "morning", owner: "guardian", slot: "morning", localDate: "2026-12-15" },
      at,
    ))!;
    await briefs.stage(lease, [{ id: "mail:e1", fingerprint: "any" }], "main", "m1", at);
    await briefs.published(lease, "brief", at);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("line for e2");
    expect(s.turns[0]).not.toContain("line for e1");
    expect(await s.items.owedToConcierge()).toEqual([]);
    s.stop();
  });
});

describe("follows in several Concierge chats", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  /** The chat the guardian's follow of `source` reports to, as the list shows it. */
  const chatOf = async (s: ReturnType<typeof setup>, source: MailSource["kind"] = "google") =>
    watchIn(await s.following().list(), source)?.follows?.[0]?.chat;

  it("reports a new follow to the chat that asked, and the main chat when none did", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    s.calling.chat = null;
    await s.following().follow({ source: "microsoft" });
    expect(await chatOf(s)).toEqual({
      id: "calendar",
      name: "Calendar",
      main: false,
    });
    expect(await chatOf(s, "microsoft")).toEqual({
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
    await s.following().follow({ source: "google" });
    expect(await chatOf(s)).toEqual({
      id: "discord-900",
      name: "#team",
      main: false,
    });
    s.stop();
  });

  it("keeps a follow's chat when another chat follows it again, and says where it reports", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.action("core:concierge_follow").execute({ source: "google" }, {} as never);
    s.calling.chat = "concierge";
    const again = await s
      .action("core:concierge_follow")
      .execute({ source: "google" }, {} as never);
    expect(again).toMatchObject({
      status: "ok",
      data: { chat: { id: "calendar" }, note: expect.stringContaining('chatId "concierge"') },
    });
    expect(await chatOf(s)).toMatchObject({ id: "calendar" });
    s.stop();
  });

  it("moves a follow's alerts to another chat with chatId, and refuses a chat that is not a Concierge chat", async () => {
    const s = setup();
    await s.following().follow({ source: "google" });
    const moved = await s
      .action("core:concierge_following_configure")
      .execute({ source: "google", chatId: "calendar" }, {} as never);
    expect(moved.status).toBe("ok");
    expect(await chatOf(s)).toMatchObject({ id: "calendar" });
    const refused = await s
      .action("core:concierge_following_configure")
      .execute({ source: "google", chatId: "task-1" }, {} as never);
    expect(refused).toMatchObject({ status: "error" });
    expect(await chatOf(s)).toMatchObject({ id: "calendar" });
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
    await s.following().follow({ source: "google" });
    let durableCalls = 0;
    s.service.deliverImportant = async () => {
      durableCalls++;
      throw new Error("must not call durable local publisher");
    };
    await fire(s, "external");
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
    await s.following().follow({ source: "google" });
    s.calling.chat = null;
    await s.following().follow({ source: "microsoft" });
    await fire(s, "e1");
    await fire(s, "e2", { source: "microsoft" });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats.sort()).toEqual(["calendar", "concierge"]);
    const calendarTurn = s.turns[s.turnChats.indexOf("calendar")];
    expect(calendarTurn).toContain("line for e1");
    expect(calendarTurn).not.toContain("line for e2");
    // Archived: what still reports to it goes to the main chat.
    s.liveChats.delete("calendar");
    s.turnChats.length = 0;
    await fire(s, "e3");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual(["concierge"]);
    s.stop();
  });

  it("moves a retired chat's follows and owed items to the main chat", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e1: "digest" } });
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect((await undelivered(s)).map((i) => i.chatId)).toEqual(["calendar"]);
    expect(await s.following().moveToMainChat("calendar")).toBe(1);
    expect(await chatOf(s)).toMatchObject({ id: "concierge", main: true });
    expect((await undelivered(s)).map((i) => i.chatId)).toEqual([null]);
    s.stop();
  });

  it("lists a chat's follows for the Tasks panel from what is stored, asking no service", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    await s.following().follow({ source: "microsoft" });
    s.calling.chat = null;
    await s.following().configure({ source: "microsoft", kinds: { new_mail: false } });
    s.calls.length = 0;
    const rows = await s.following().followsIn!("calendar", GUARDIAN_OWNER);
    expect(s.calls).toEqual([]);
    expect(rows.map((r) => [r.label, r.target, r.state])).toEqual([
      ["Gmail", ME, "active"],
      ["Outlook", WORK, "off"],
    ]);
    s.stop();
  });

  it("answers a follow's state from the mailboxes read last, and tells the list when a fresh read changes it", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const options: Parameters<typeof setup>[0] = { mailbox };
    const s = setup(options);
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    s.calling.chat = null;
    mailbox.current = NOT_CONNECTED;
    // `list` reads the mailboxes, as the connector list does: they are warm now.
    await s.following().list();
    const asked = () =>
      s.calls.filter(([name, { source }]) => name === "mail_status" && source === "google").length;
    const before = asked();
    let told = 0;
    const stop = s.following().onChange!(() => told++);
    const stateIn = async () =>
      (await s.following().followsIn!("calendar", GUARDIAN_OWNER)).map((r) => r.state);
    expect(await stateIn()).toEqual(["unavailable"]);
    expect(asked()).toBe(before);
    // Past the TTL it answers at once from the last read, and reads the mailboxes again.
    mailbox.current = ready();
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
    // A chat with no follows reads no mailbox, however old the last read.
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
    await s.following().follow({ source: "google" });
    await s.following().follow({ source: "microsoft" });
    s.calling.chat = null;
    // A delete's move marks nothing; an archive's marks each follow it moves.
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(2);
    s.liveChats.delete("calendar");
    const moved = async () =>
      (await s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER))
        .map((f) => f.source)
        .sort();
    expect(await moved()).toEqual(["google", "microsoft"]);
    // Another owner has none of them.
    expect(await s.following().followsMovedFrom("calendar", null, "visitor:acct-ann")).toEqual([]);
    // Moved to another chat, or changed where it is: only the last stays.
    await s.following().configure({ source: "microsoft", chatId: "trips" });
    await s.following().configure({
      source: "google",
      chatId: "concierge",
      preference: "only failures",
    });
    expect(await moved()).toEqual(["google"]);

    s.liveChats.set("calendar", { id: "calendar", name: "Calendar", main: false });
    expect(await s.following().restoreToChat("calendar", null, GUARDIAN_OWNER, true)).toBe(1);
    expect(await chatOf(s)).toMatchObject({ id: "calendar" });
    expect(await s.following().followsOfChat("trips", GUARDIAN_OWNER)).toMatchObject([
      { source: "microsoft" },
    ]);
    expect(await moved()).toEqual([]);
    s.stop();
  });

  it("lists what an archive moved or would move without holding up a follow change behind a slow source", async () => {
    const options: Parameters<typeof setup>[0] = {};
    const s = setup(options);
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    s.calling.chat = null;
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(1);
    // Past the mailboxes' TTL, a service that does not answer yet.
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
    expect(await moved).toEqual([{ source: "google", label: "Gmail", target: ME }]);
    await inChat;
    s.stop();
  });

  it("keeps an archive's follows in the main chat when the restore says so, and forgets they moved", async () => {
    const s = setup();
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    s.calling.chat = null;
    expect(await s.following().moveToMainChat("calendar", null)).toBe(1);
    // Moved by a delete: nothing to move back.
    expect(await s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER)).toEqual([]);
    await s.following().configure({ source: "google", chatId: "calendar" });
    expect(await s.following().moveToMainChat("calendar", null, true)).toBe(1);
    expect(await s.following().restoreToChat("calendar", null, GUARDIAN_OWNER, false)).toBe(0);
    expect(await chatOf(s)).toMatchObject({ id: "concierge", main: true });
    expect(await s.following().followsMovedFrom("calendar", null, GUARDIAN_OWNER)).toEqual([]);
    s.stop();
  });

  it("lists only one chat's follows of one owner, and ending them keeps another person's", async () => {
    const s = setup();
    const ann = "visitor:acct-ann";
    const annMainChat = mainChatIdOf(ann);
    s.liveChats.set(annMainChat, { id: annMainChat, name: "Concierge", main: true });
    s.chatOwners.set(annMainChat, ann);
    // The guardian follows two mailboxes from two chats; Ann follows one of them.
    s.calling.chat = "calendar";
    await s.following().follow({ source: "google" });
    s.calling.chat = null;
    await s.following().follow({ source: "microsoft" });
    s.calling.chat = annMainChat;
    await s.action("core:concierge_follow").execute({ source: "google" }, {} as never);
    s.calling.chat = null;
    expect(await s.following().followsOfChat("calendar", GUARDIAN_OWNER)).toEqual([
      { source: "google", label: "Gmail", target: ME },
    ]);
    // Another owner's follow of the same mailbox is not this chat's.
    expect(await s.following().followsOfChat("calendar", ann)).toEqual([]);

    expect(await s.following().unfollow("google", ME, GUARDIAN_OWNER)).toEqual({ removed: true });
    expect(await s.following().followsOfChat("calendar", GUARDIAN_OWNER)).toEqual([]);
    expect(await s.following().followsOfChat(annMainChat, ann)).toHaveLength(1);
    expect(guardianFollows(s).map((f) => f.source)).toEqual(["microsoft"]);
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

  it("tells a visitor's follow only to them, in their main chat", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup({ triage: { e1: "important", e2: "digest" } }));
    s.calling.chat = annMain;
    await s.action("core:concierge_follow").execute({ source: "google" }, {} as never);
    s.calling.chat = null;
    // The guardian follows nothing, and Ann's follow is not in their list.
    expect(await chatOf(s)).toBeUndefined();
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual([annMain]);
    expect(s.turns.at(-1)).toContain("line for e1");

    expect((await undelivered(s, ANN)).map((i) => i.eventId)).toEqual(["e1", "e2"]);
    expect(await undelivered(s)).toEqual([]);
    s.stop();
  });

  it("tells one event to each person who follows it, while they do", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup());
    await s.following().follow({ source: "google" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "google" }, ANN);
    s.calling.chat = null;
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect([...s.turnChats].sort()).toEqual([annMain, "concierge"].sort());
    for (const turn of s.turns) expect(turn).toContain("line for e1");

    await s.following().unfollow("google", ME, ANN);
    s.turnChats.length = 0;
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual(["concierge"]);
    s.stop();
  });

  it("moves a visitor's schedules with their zone", async () => {
    const s = withAnn(setup());
    await s.following().follow({ source: "google" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "google" }, ANN);
    s.calling.chat = null;
    await s.following().setTimezone(ANN, "Asia/Shanghai");
    await s.following().setTimezone(ANN, "Asia/Shanghai");
    await s.following().setTimezone(ANN, "Europe/Paris");
    // Told once for each change. The guardian's float on their own.
    expect(s.movedZones).toEqual([
      [ANN, "Asia/Shanghai"],
      [ANN, "Europe/Paris"],
    ]);
    s.stop();
  });

  it("keeps a follow its owner's when its chat is gone and nothing else remembers whose it was", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup({ triage: { e1: "important" } }));
    s.liveChats.set("ann-topic", { id: "ann-topic", name: "Trips", main: false });
    s.chatOwners.set("ann-topic", ANN);
    s.calling.chat = "ann-topic";
    await s.following().follow({ source: "google" }, ANN);
    s.calling.chat = null;
    // The topic chat is gone, and with it every record of whose it was.
    s.liveChats.delete("ann-topic");
    s.chatOwners.delete("ann-topic");
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual([annMain]);
    expect(await undelivered(s)).toEqual([]);
    s.stop();
  });

  it("keeps an event queued before an unfollow its owner's, never the guardian's", async () => {
    rs.useFakeTimers();
    const s = withAnn(setup({ triage: { e1: "important" } }));
    s.calling.chat = annMain;
    await s.following().follow({ source: "google" }, ANN);
    s.calling.chat = null;
    await fire(s, "e1");
    // Ann stops following while the event waits in the batch.
    await s.following().unfollow("google", ME, ANN);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turnChats).toEqual([annMain]);
    expect((await undelivered(s, ANN)).map((i) => i.chatId)).toEqual([annMain]);
    expect(await undelivered(s)).toEqual([]);
    s.stop();
  });

  it("keeps each person's quiet hours to themselves", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T23:00:00.000Z"));
    const s = withAnn(setup());
    await s.following().follow({ source: "google" });
    s.calling.chat = annMain;
    await s.following().follow({ source: "google" }, ANN);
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

describe("the follows of an older version", () => {
  /** A follow of a service, as a version that could follow it kept it. */
  const older = (change: Partial<FollowSetting> = {}, account = "acct"): FollowSetting => ({
    now: true,
    digest: true,
    preference: null,
    chat: null,
    service: { account, kinds: ["any"], options: {} },
    ...change,
  });
  const seed = (s: ReturnType<typeof setup>, follows: FollowSettings) =>
    s.settings.set(FOLLOW_SETTINGS_KEY, follows);
  const saidIn = (s: ReturnType<typeof setup>, chat: string) =>
    s.said.filter(([to]) => to === chat).map(([, part]) => (part as { content: string }).content);

  it("gives a mailbox's follow its mail beside an ended one of the same address in another case", async () => {
    const s = setup();
    await s.following().follow({ source: "google" });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    const written = ME.toUpperCase();
    seed(s, {
      guardian: {
        ...guardian,
        [`google:${written}`]: { ...guardian!.google!, target: written, ended: true },
      },
    });
    expect(await s.core.followed("google", ME)).toBe(true);
    await s.following().configure({ source: "google", target: ME, preference: "Work." });
    expect(guardianFollows(s).map(({ target }) => target)).toEqual([ME]);
    s.stop();
  });

  it.each([
    "first",
    "last",
  ])("keeps one follow of a mailbox stored twice, the other case %s", async (place) => {
    const s = setup();
    await s.following().follow({ source: "google", preference: "Work." });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    const written = ME.toUpperCase();
    const other = {
      [`google:${written}`]: { ...guardian!.google!, target: written, preference: null },
    };
    seed(s, {
      guardian: place === "first" ? { ...other, ...guardian } : { ...guardian, ...other },
    });
    await s.following().configure({ source: "google", target: ME, chatId: "calendar" });
    expect(guardianFollows(s)).toMatchObject([{ target: ME, preference: "Work." }]);
    expect(await s.following().unfollow("google", ME)).toEqual({ removed: true });
    expect(await s.core.followed("google", ME)).toBe(false);
    s.stop();
  });

  it("ends the follow stored in another case when another mailbox takes its place", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const s = setup({ mailbox });
    await s.following().follow({ source: "google" });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    const written = ME.toUpperCase();
    seed(s, { guardian: { [`google:${written}`]: { ...guardian!.google!, target: written } } });
    mailbox.current = ready("new@example.com");
    await s.following().follow({ source: "google" });
    expect(await s.core.followed("google", ME)).toBe(false);
    expect(await s.core.followed("google", "new@example.com")).toBe(true);
    s.stop();
  });

  it("forgets what another service's ended follow kept by its exact name", async () => {
    const s = setup();
    seed(s, {
      guardian: {
        "custom:abc": older({ target: "abc", ended: true }),
        "custom:ABC": older({ target: "ABC", ended: true }),
      },
    });
    await s.following().unfollow("custom", "abc");
    expect(guardianFollows(s).map(({ target }) => target)).toEqual(["ABC"]);
    s.stop();
  });

  it("ends those of every service that can no longer be followed, and tells each owner once per chat", async () => {
    const s = setup({ language: "zh-CN" });
    const ann = "visitor:acct-ann";
    const annMain = mainChatIdOf(ann);
    s.liveChats.set(annMain, { id: annMain, name: "Concierge", main: true });
    s.chatOwners.set(annMain, ann);
    await s.following().follow({ source: "google" });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    seed(s, {
      guardian: {
        ...guardian,
        "github:acme/widgets": older({ target: "acme/widgets" }),
        "github:acme/tools": older({ target: "acme/tools", chat: "calendar" }),
        googlecalendar: older({ target: "acct" }),
        linear: older({ target: "acct" }),
        notion: older({ target: "acct" }),
        stripe: older({ target: "acct" }),
        // From an app outside Rome, known by its id alone.
        "acme-crm:deals": older({ target: "deals" }),
      },
      [ann]: { notion: older({ target: "acct", chat: annMain }) },
    });
    await s.refresh();
    expect(
      guardianFollows(s)
        .filter((f) => !f.ended)
        .map((f) => f.source),
    ).toEqual(["google"]);
    expect(guardianFollows(s)).toHaveLength(8);
    expect(await s.following().followsOfChat("calendar", GUARDIAN_OWNER)).toEqual([]);
    expect(saidIn(s, "calendar")).toEqual([
      expect.stringContaining("Rome 不再关注这些了：GitHub acme/tools。"),
    ]);
    const [main, ...more] = saidIn(s, "concierge");
    expect(more).toEqual([]);
    expect(main).toContain(
      "Rome 不再关注这些了：GitHub acme/widgets、Google Calendar、Linear、Notion、Stripe、acme-crm deals。",
    );
    expect(main).toContain("每天早上汇总我的 PR 和 issue");
    expect(saidIn(s, annMain)).toEqual(["Rome 不再关注这些了：Notion。"]);
    // A second check finds nothing left to end, and says nothing again.
    await s.refresh();
    expect(s.said).toHaveLength(3);
    s.stop();
  });

  it("ends them in the form kept before the settings too", async () => {
    const s = setup();
    s.settings.set("conciergeFollowing", {
      follows: [
        { source: "github", target: "acme/widgets", account: "acct", kinds: ["any"], options: {} },
      ],
    });
    await s.refresh();
    expect(guardianFollows(s)).toMatchObject([{ source: "github", ended: true }]);
    expect(saidIn(s, "concierge")).toEqual([
      expect.stringContaining("Rome no longer follows these: GitHub acme/widgets."),
    ]);
    s.stop();
  });

  it("ends them some time after boot, without being asked", async () => {
    rs.useFakeTimers();
    const s = setup();
    seed(s, { guardian: { notion: older() } });
    await rs.advanceTimersByTimeAsync(2 * 60_000);
    expect(saidIn(s, "concierge")).toEqual(["Rome no longer follows these: Notion."]);
    // The Composio services are read by then too, for a turn's first header.
    expect(s.following().connectedServices!()?.map((c) => c.service)).toEqual(["linear"]);
    s.stop();
    rs.useRealTimers();
  });

  it("moves those of Composio's Gmail once Gmail reads a mailbox, with their words and chat", async () => {
    const mailbox: { current: MailStatus } = { current: NOT_CONNECTED };
    const s = setup({ mailbox });
    seed(s, {
      guardian: {
        gmail: older({
          target: "old@example.com",
          preference: "Only my landlord.",
          chat: "calendar",
          service: {
            account: "old@example.com",
            kinds: ["new_mail"],
            options: { recipients: "to" },
          },
        }),
      },
    });
    await s.refresh();
    expect(guardianFollows(s).map((f) => f.source)).toEqual(["gmail"]);

    mailbox.current = ready();
    await s.refresh();
    expect(guardianFollows(s)).toEqual([
      {
        source: "google",
        target: ME,
        now: true,
        digest: true,
        preference: "Only my landlord.\nMail sent to: Me directly",
        chat: "calendar",
        // From the move on: the old address's follow says nothing of this one's mail.
        createdAt: expect.any(Number),
      },
    ]);
    expect(s.said).toEqual([]);
    expect(await fire(s, "m1")).toBe(1);
    s.stop();
  });

  it.each([
    "google",
    `google:${ME}`,
  ])("keeps the Gmail follow its owner has at %s, and drops Composio's", async (key) => {
    const s = setup();
    await s.following().follow({ source: "google", preference: "New wish." });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    seed(s, { guardian: { [key]: guardian!.google!, gmail: older({ preference: "Old wish." }) } });
    await s.refresh();
    expect(guardianFollows(s).map((f) => [f.source, f.preference])).toEqual([
      ["google", "New wish."],
    ]);
    s.stop();
  });

  it("drops Composio's beside two mailboxes too, once its owner follows one, and keeps it before", async () => {
    const second: { current?: MailStatus } = { current: ready("me@home.example") };
    const s = setup({ second });
    seed(s, { guardian: { gmail: older({ preference: "Old wish." }) } });
    await s.refresh();
    expect(guardianFollows(s).map((f) => f.source)).toEqual(["gmail"]);
    await s.following().follow({ source: "google", target: ME });
    await s.following().unfollow("google", ME);
    second.current = undefined;
    await s.refresh();
    expect(guardianFollows(s)).toEqual([]);
    s.stop();
  });
});

describe("delivery", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("has both on for a follow that names none, and changes one switch at a time", async () => {
    const s = setup();
    const made = await s.following().follow({ source: "google" });
    expect(made.delivery).toEqual({ now: true, digest: true });
    const changed = await s.following().configure({ source: "google", delivery: { now: false } });
    expect(changed?.delivery).toEqual({ now: false, digest: true });
    const list = await s.following().list();
    expect(watchIn(list, "google")?.follows?.[0]?.delivery).toEqual({ now: false, digest: true });
    s.stop();
  });

  it("refuses both off, and a switch it does not know", async () => {
    const s = setup();
    await s.following().follow({ source: "google", delivery: { now: false } });
    await expect(
      s.following().configure({ source: "google", delivery: { digest: false } }),
    ).rejects.toThrow("now or digest on");
    await expect(
      s.following().configure({
        source: "google",
        delivery: { later: true } as unknown as { now: boolean },
      }),
    ).rejects.toThrow('no "later"');
    s.stop();
  });

  it("starts no turn for an important item of a follow told only in the brief", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({
      source: "google",
      delivery: { now: false, digest: true },
    });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["e1", "e2"]]);
    // No important turn: the brief reads the item itself.
    expect(s.turns).toEqual([]);
    expect(await s.items.owedToConcierge()).toEqual([]);
    // Triage reads it as told only once a brief told it.
    const toldBefore = () => JSON.parse(s.prompts.at(-1)!.split("\n\n")[2]!).recentlyTold;
    await fire(s, "e3");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(toldBefore()).toEqual([]);
    await s.items.settledEvents(GUARDIAN_OWNER, ["e1", "e3"], new Date());
    await fire(s, "e4");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(toldBefore()).toHaveLength(2);
    s.stop();
  });

  it("tells an important item of a follow left out of the brief at once, and delivers nothing else", async () => {
    rs.useFakeTimers();
    const s = setup({ triage: { e2: "digest" } });
    await s.following().follow({
      source: "google",
      delivery: { now: true, digest: false },
    });
    await fire(s, "e1");
    await fire(s, "e2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("line for e1");
    // Neither item waits: e1 was told, e2 had nowhere to go.
    expect(await undelivered(s)).toEqual([]);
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
    await s.following().follow({ source: "google", delivery: { now: true, digest: false } });
    await fire(s, "e1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("Not classified:");
    expect(await s.items.owedToConcierge()).toEqual([]);
    s.stop();
  });

  it("tells an item past the hourly cap once the hour is over, when no brief would", async () => {
    rs.useFakeTimers();
    const s = setup();
    const delivery = { now: true, digest: false };
    await s.following().follow({ source: "google", delivery });
    // Another mailbox that tells in another chat, so that each batch takes two turns.
    await s.following().follow({ source: "microsoft", delivery, chatId: "calendar" });
    const batch = () => rs.advanceTimersByTimeAsync(5 * 60_000);
    for (let n = 1; n <= 6; n++) {
      await fire(s, `google:${n}`);
      await fire(s, `microsoft:${n}`, { source: "microsoft" });
      await batch();
    }
    expect(s.turns).toHaveLength(12);
    await fire(s, "google:7");
    await batch();
    expect(s.turns).toHaveLength(12);
    await rs.advanceTimersByTimeAsync(60 * 60_000);
    expect(s.turns).toHaveLength(13);
    expect(s.turns[12]).toContain("google:7");
    s.stop();
    rs.useRealTimers();
  });
});

describe("whether a source can be followed now", () => {
  it("is ready once its mailbox is and its watch could start", async () => {
    const s = setup();
    expect(await s.following().sourceStatus("google", "c1")).toEqual({
      status: "ready",
      target: ME,
    });
    expect(await s.following().sourceStatus("nowhere", "c1")).toEqual({ status: "none" });
    s.stop();
  });

  it("waits while the watch cannot start, as when the mailbox cannot be notified yet", async () => {
    const s = setup({ refuse: "the gateway is not configured" });
    expect(await s.following().sourceStatus("google", "c1")).toEqual({ status: "waiting" });
    s.stop();
  });

  it("waits while the mailbox is not ready", async () => {
    const s = setup({ mailbox: { current: { status: "no_relay", reason: "No relay." } } });
    expect(await s.following().sourceStatus("google", "c1")).toEqual({ status: "waiting" });
    s.stop();
  });
});

describe("two mailboxes of one service", () => {
  afterEach(() => {
    rs.useRealTimers();
  });
  const HOME = "me@home.example";
  const live = (s: ReturnType<typeof setup>) =>
    guardianFollows(s)
      .filter((follow) => !follow.ended)
      .map(({ target, preference }) => [target, preference])
      .sort();
  /** Each Gmail connection's follows in the list, by address and state. */
  const listed = async (s: ReturnType<typeof setup>) =>
    (await s.following().list()).connectors
      .filter((each) => each.service === "google")
      .map(({ connectionId, capabilities }) => [
        connectionId,
        ...capabilities.watch.follows!.map(({ target, state }) => `${target} ${state}`),
      ]);

  it("follows each by its address, with its own words, and lists it at its connection", async () => {
    const s = setup({ second: { current: ready(HOME) } });
    await s.following().follow({ source: "google", target: ME, preference: "Work." });
    await s.following().follow({ source: "google", target: HOME, preference: "My landlord." });
    expect(live(s)).toEqual([
      [ME, "Work."],
      [HOME, "My landlord."],
    ]);
    expect(await listed(s)).toEqual([
      ["c1", `${ME} active`],
      ["c3", `${HOME} active`],
    ]);
    expect(await s.core.followed("google", ME)).toBe(true);
    expect(await s.core.followed("google", HOME)).toBe(true);
    // Followed again, each keeps its place.
    await s.following().follow({ source: "google", target: HOME });
    await s.following().configure({ source: "google", target: ME, preference: "Clients." });
    expect(live(s)).toEqual([
      [ME, "Clients."],
      [HOME, "My landlord."],
    ]);
    await s.following().unfollow("google", ME);
    expect(live(s)).toEqual([[HOME, "My landlord."]]);
    s.stop();
  });

  it("tells the mail of one whose address was stored in another case", async () => {
    const s = setup({ second: { current: ready(HOME) } });
    await s.following().follow({ source: "google", target: ME });
    await s.following().follow({ source: "google", target: HOME, preference: "My landlord." });
    const { guardian } = s.settings.get(FOLLOW_SETTINGS_KEY) as FollowSettings;
    const { [`google:${HOME}`]: home, ...others } = guardian!;
    const written = HOME.toUpperCase();
    s.settings.set(FOLLOW_SETTINGS_KEY, {
      guardian: { ...others, [`google:${written}`]: { ...home, target: written } },
    });
    expect(await s.core.followed("google", HOME)).toBe(true);
    await s.following().configure({ source: "google", target: HOME, preference: "My sister." });
    expect(await s.core.followed("google", HOME)).toBe(true);
    await s.following().follow({ source: "google", target: HOME });
    expect(await s.core.followed("google", HOME)).toBe(true);
    expect(live(s)).toEqual([
      [ME, null],
      [HOME, "My sister."],
    ]);
    expect(guardianFollows(s)).toHaveLength(2);
    s.stop();
  });

  it("gives a mailbox that comes back beside another its own words again", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const second: { current?: MailStatus } = {};
    const s = setup({ mailbox, second });
    await s.following().follow({ source: "google", preference: "Invoices.", chatId: "calendar" });
    // Another one takes its place, and with it its follow.
    mailbox.current = ready(HOME);
    await s.following().follow({ source: "google" });
    await s.following().configure({ source: "google", preference: "My landlord." });
    second.current = ready();
    await s.following().follow({ source: "google", target: ME });
    expect(live(s)).toEqual([
      [ME, "Invoices."],
      [HOME, "My landlord."],
    ]);
    // Nor does the default line come back, which its own words had replaced.
    expect(guardianFollows(s).find(({ target }) => target === ME)).not.toHaveProperty("guidance");
    // A third beside them starts with nothing of theirs, also once one is gone.
    second.current = ready("third@example.com");
    await s.following().follow({ source: "google", target: "third@example.com" });
    expect(live(s)).toEqual([
      [ME, "Invoices."],
      [HOME, "My landlord."],
      ["third@example.com", null],
    ]);
    s.stop();
  });

  it("gives a mailbox its own words again also when the one in its place is followed no more", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const second: { current?: MailStatus } = {};
    const s = setup({ mailbox, second });
    await s.following().follow({ source: "google", preference: "Invoices.", chatId: "calendar" });
    mailbox.current = ready(HOME);
    await s.following().follow({ source: "google" });
    await s.following().unfollow("google", HOME);
    second.current = ready();
    await s.following().follow({ source: "google", target: ME });
    expect(guardianFollows(s)).toMatchObject([
      { target: ME, preference: "Invoices.", chat: "calendar" },
    ]);
    s.stop();
  });

  it("leaves the follow of a disconnected one when the other is unfollowed twice", async () => {
    const second: { current?: MailStatus } = { current: ready(HOME) };
    const s = setup({ second });
    await s.following().follow({ source: "google", target: ME });
    await s.following().follow({ source: "google", target: HOME, preference: "My landlord." });
    second.current = undefined;
    expect(await s.following().unfollow("google", "")).toEqual({ removed: true });
    expect(await s.following().unfollow("google", "")).toEqual({ removed: false });
    expect(live(s)).toEqual([[HOME, "My landlord."]]);
    s.stop();
  });

  it("starts a mailbox anew when several were followed before it", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const second: { current?: MailStatus } = { current: ready(HOME) };
    const s = setup({ mailbox, second });
    await s.following().follow({ source: "google", target: ME, preference: "Work." });
    await s.following().follow({ source: "google", target: HOME, preference: "My landlord." });
    second.current = undefined;
    mailbox.current = ready("third@example.com");
    await s.following().follow({ source: "google" });
    expect(live(s)).toEqual([
      [ME, "Work."],
      [HOME, "My landlord."],
      ["third@example.com", null],
    ]);
    expect(await s.core.followed("google", "third@example.com")).toBe(true);
    s.stop();
  });

  it("shows the follow of a broken mailbox there, also while its address is not known", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const s = setup({ mailbox, second: { current: ready(HOME) } });
    await s.following().follow({ source: "google", target: ME });
    await s.following().follow({ source: "google", target: HOME });
    mailbox.current = NOT_CONNECTED;
    expect(await listed(s)).toEqual([
      ["c1", `${ME} unavailable`],
      ["c3", `${HOME} active`],
    ]);
    s.stop();
  });

  it("asks which one is meant also when the second was connected just now", async () => {
    const second: { current?: MailStatus } = {};
    const s = setup({ second });
    await s.following().follow({ source: "google" });
    second.current = ready(HOME);
    await expect(
      s.following().configure({ source: "google", preference: "Work." }),
    ).rejects.toThrow("more than one mailbox");
    // Refused as a whole, it leaves the quiet hours too.
    expect(
      await s.action("core:concierge_following_configure").execute(
        {
          source: "google",
          preference: "Work.",
          quietHours: { start: "22:00", end: "08:00" },
        },
        {} as never,
      ),
    ).toMatchObject({ status: "error" });
    expect((await s.following().list()).rules.quietHours).toBeNull();
    await expect(s.following().unfollow("google", "")).rejects.toThrow("more than one mailbox");
    expect(live(s)).toEqual([[ME, null]]);
    // An address is one however it is written.
    await s
      .following()
      .configure({ source: "google", target: ME.toUpperCase(), preference: "Work." });
    expect(live(s)).toEqual([[ME, "Work."]]);
    expect(await s.following().unfollow("google", ME.toUpperCase())).toEqual({ removed: true });
    s.stop();
  });

  it("takes a mailbox's own address before the name of a broken sign-in", async () => {
    const s = setup({
      mailbox: { current: NOT_CONNECTED, address: HOME },
      second: { current: ready(HOME) },
    });
    await s.following().follow({ source: "google", target: HOME });
    expect(await listed(s)).toEqual([["c1"], ["c3", `${HOME} active`]]);
    s.stop();
  });

  it("ends no other follow for one that is broken, and asks when it cannot tell", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const second: { current?: MailStatus } = { current: ready(HOME) };
    const s = setup({ mailbox, second });
    await s.following().follow({ source: "google", target: ME });
    await s.following().follow({ source: "google", target: HOME });
    // One is disconnected, and the broken one's sign-in goes by that one's address.
    second.current = undefined;
    Object.assign(mailbox, { current: NOT_CONNECTED, address: HOME });
    await expect(s.following().unfollow("google", "")).rejects.toThrow(
      "More than one mailbox is followed",
    );
    expect(live(s)).toHaveLength(2);
    s.stop();
  });

  it("never picks one that is not named", async () => {
    const s = setup({ second: { current: ready(HOME) } });
    const names = `more than one mailbox, so set target to the one it is about: ${ME}, ${HOME}`;
    await expect(s.following().follow({ source: "google" })).rejects.toThrow(names);
    await expect(
      s.following().follow({ source: "google", target: "other@example.com" }),
    ).rejects.toThrow("Gmail has no mailbox other@example.com");
    await s.following().follow({ source: "google", target: ME });
    await expect(s.following().unfollow("google", "")).rejects.toThrow(names);
    await s.following().follow({ source: "google", target: HOME });
    await expect(
      s.following().configure({ source: "google", delivery: { now: false } }),
    ).rejects.toThrow(names);
    await expect(s.following().unfollow("google", "")).rejects.toThrow(names);
    expect(live(s)).toHaveLength(2);
    s.stop();
  });

  it("leaves the follow of a broken mailbox where it is when another is connected", async () => {
    const mailbox: { current: MailStatus } = { current: ready() };
    const second: { current?: MailStatus } = {};
    const s = setup({ mailbox, second });
    await s.following().follow({ source: "google", preference: "Work." });
    mailbox.current = NOT_CONNECTED;
    second.current = ready(HOME);
    expect(await s.following().sourceStatus("google", "c3")).toEqual({
      status: "ready",
      target: HOME,
    });
    await s.following().follow({ source: "google", target: HOME });
    expect(live(s)).toEqual([
      [ME, "Work."],
      [HOME, null],
    ]);
    mailbox.current = ready();
    expect(await listed(s)).toEqual([
      ["c1", `${ME} active`],
      ["c3", `${HOME} active`],
    ]);
    // The first is disconnected: its follow is still there to end, and not on.
    mailbox.current = ready(HOME);
    second.current = undefined;
    expect(await listed(s)).toEqual([["c1", `${ME} unavailable`, `${HOME} active`]]);
    await s.following().unfollow("google", HOME);
    expect(await listed(s)).toEqual([["c1", `${ME} unavailable`]]);
    s.stop();
  });

  it("tells triage the account of each", async () => {
    rs.useFakeTimers();
    const s = setup({ second: { current: ready(HOME) } });
    await s.following().follow({ source: "google", target: ME });
    await s.following().follow({ source: "google", target: HOME });
    await fire(s, "a");
    await fire(s, "b", { target: HOME, account: HOME });
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(JSON.parse(s.prompts[0]!.split("\n\n")[2]!).accounts).toEqual([
      { source: "google", account: ME },
      { source: "google", account: HOME },
    ]);
    s.stop();
  });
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

describe("collected mail", () => {
  /** Hands on one collected mail, as the collector does. */
  const mail = (s: ReturnType<typeof setup>, id: string, account = ME) =>
    s.core.send("google", [{ id, kind: "New mail", title: "Fix it", target: account, account }]);

  it("leaves the mailbox's subscription to its own watch", async () => {
    const s = setup();
    await s.following().follow({ source: "google" });
    s.calls.length = 0;
    await s.refresh();
    expect(s.calls.map(([name]) => name)).toEqual(["mail_status", "mail_status"]);
    s.stop();
  });

  it("reaches each follow, and none once unfollowed", async () => {
    rs.useFakeTimers();
    const s = setup();
    await s.following().follow({ source: "google", target: ME });
    await s.following().follow({ source: "google", target: ME }, "visitor:other");
    await mail(s, "email");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged.flat()).toEqual(["email", "email"]);
    await s.following().unfollow("google", ME);
    // One person's follow is enough for the mailbox's mail to be read.
    expect(await s.core.followed("google", ME)).toBe(true);
    expect(await s.core.followed("google", "another@example.com")).toBe(false);
    await s.following().unfollow("google", ME, "visitor:other");
    expect(await s.core.followed("google", ME)).toBe(false);
    expect(await mail(s, "unfollowed")).toBe(0);
    s.stop();
    rs.useRealTimers();
  });

  it("goes on with a mailbox followed in the older form, and leaves another mailbox's mail out", async () => {
    rs.useFakeTimers();
    const mailbox: { current: MailStatus } = { current: ready() };
    const s = setup({ mailbox });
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
    await mail(s, "m1");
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
    mailbox.current = ready("new@example.com");
    await s.refresh();
    const other = (id: string) => mail(s, id, "new@example.com");
    await other("n1");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["m1"]]);
    expect(await s.following().follow({ source: "google" })).toMatchObject({
      target: "new@example.com",
      preference: "Not CI mail.",
      chat: { id: "calendar" },
    });
    await other("n2");
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["m1"], ["n2"]]);

    // Their own words take the place of the default line, which they may contradict.
    await s.following().configure({ source: "google", preference: "Only mail to me, not cc." });
    await other("n3");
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
    const mailbox: { current: MailStatus } = { current: ready() };
    const s = setup({ mailbox });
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
    mailbox.current = ready("old@example.com");
    await s.refresh();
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
    mailbox.current = ready("third@example.com");
    await s.refresh();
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
    const mailbox: { current: MailStatus } = { current: ready() };
    const s = setup({ mailbox });
    const connect = async (account: string) => {
      mailbox.current = ready(account);
      await s.refresh();
      await s.following().follow({ source: "google" });
    };
    await s.following().follow({ source: "google", chatId: "calendar" });
    await mail(s, "a1");
    await connect("new@example.com");
    // Nothing new is taken for the mailbox before.
    expect(await mail(s, "a2")).toBe(0);
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.triaged).toEqual([["a1"]]);
    expect(s.turnChats).toEqual(["calendar"]);

    // Back to it, it is followed again.
    await connect("me@example.com");
    await mail(s, "a3");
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
    const s = setup();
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
    const options = { triage: { noise: "ignore" as const } };

    it("tells the mail once, after the boot delay", async () => {
      const before = setup(options);
      await before.following().follow({ source: "google" });
      await mail(before, "m1");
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
      await mail(before, "m1");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(before.triaged).toEqual([["m1"]]);
      expect(await undelivered(before)).toEqual([]);
      before.crash();

      const s = setup({ ...options, after: before });
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["m1"]]);
      expect((await undelivered(s)).map((item) => item.eventId)).toEqual(["m1"]);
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
      await mail(before, "m1");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      before.crash();
      closeModel(new Error("Rome is shutting down"));
      await rs.advanceTimersByTimeAsync(0);
      expect(await undelivered(before)).toEqual([]);

      const s = setup({ ...options, after: before });
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["m1"]]);
      expect(s.turns.join().match(/line for m1/g)).toHaveLength(1);
      s.stop();
    });

    it("forgets an ignored mail after 30 days, even when nothing else came", async () => {
      const s = setup(options);
      await s.following().follow({ source: "google" });
      await mail(s, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      await rs.advanceTimersByTimeAsync(29 * DAY);
      await mail(s, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["noise"]]);
      await rs.advanceTimersByTimeAsync(DAY);
      await mail(s, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      expect(s.triaged).toEqual([["noise"], ["noise"]]);
      s.stop();
    });

    it("takes a mail delivered again after it, told, ignored or still waiting, without triaging it twice", async () => {
      const before = setup(options);
      await before.following().follow({ source: "google" });
      await mail(before, "told");
      await mail(before, "noise");
      await rs.advanceTimersByTimeAsync(5 * 60_000);
      await mail(before, "waiting");
      before.crash();

      const s = setup({ ...options, after: before });
      for (const id of ["told", "noise", "waiting"]) await mail(s, id);
      await rs.advanceTimersByTimeAsync(10 * 60_000);
      expect(s.triaged).toEqual([["waiting"]]);
      expect(s.turns).toHaveLength(1);
      // A triaged event keeps its id and what was decided, never its text.
      expect(
        s.testDb.db
          .select()
          .from(conciergeFollowInbox)
          .all()
          .map((row) => [row.eventId, row.event, row.decision]),
      ).toEqual([
        ["told", null, "important"],
        ["noise", null, "ignore"],
        ["waiting", null, "important"],
      ]);
      s.stop();
    });
  });
});
