import { afterEach, describe, expect, it } from "@rstest/core";
import { ActionExecutionsRepository } from "../apps/repositories/action-executions.js";
import { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { createTestDb } from "../test/db.js";
import { BRIEF_ACTION, briefRoutineKey, ConciergeBriefSchedules } from "./brief-schedules.js";
import type { ComposioServices } from "./composio-services.js";
import { readFollowing } from "./follow-settings.js";
import { type FollowingDeps, startFollowing } from "./following.js";
import { createMailDefaults, MAIL_DEFAULTS_KEY } from "./mail-defaults.js";
import type { ConciergeService } from "./service.js";
import { type ConciergeFollowing, startServiceFollows } from "./service-follows.js";
import { createWatchSources, type MailStatus } from "./watch-sources.js";

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

const CUTOFF = Date.parse("2026-12-17T00:00:00Z");
const OLD = new Date("2026-12-01T00:00:00Z");
const ME = "me@gmail.com";

/** A Rome whose upgrade left the guardian's briefs paused and an old Gmail not followed. */
async function setup(
  options: {
    plan?: Record<string, unknown>;
    legacyFollows?: unknown[];
    offers?: unknown[];
    language?: string;
  } = {},
) {
  const { db, close } = createTestDb();
  closes.push(close);
  const routines = new RoutinesRepository(db);
  const routineRuns = new RoutineRunsRepository(db);
  const executions = new ActionExecutionsRepository(db);
  const settings = new Map<string, unknown>([
    [
      "conciergeBriefs",
      {
        version: 2,
        cutoff: CUTOFF,
        unusedBriefsRemoved: true,
        legacyFollowing: { follows: options.legacyFollows ?? [] },
        legacySuggestions: { offers: options.offers ?? [] },
        owners: {
          guardian: {
            phase: "active",
            times: ["09:00", "18:00"],
            enabled: false,
            ownerZone: "UTC",
            old: [],
            ...options.plan,
          },
        },
      },
    ],
  ]);
  const store = {
    get: async <T>(key: string) => (settings.get(key) ?? null) as T | null,
    set: async (key: string, value: unknown) => void settings.set(key, value),
  };
  const routineId = await routines.create({
    key: briefRoutineKey("guardian"),
    name: "Daily briefs",
    enabled: false,
    actionName: BRIEF_ACTION,
    args: { owner: "guardian" },
    createdBy: { owner: "guardian" },
    trigger: {
      type: "schedule",
      tzid: "UTC",
      tzMode: "floating",
      localTime: "09:00",
      rrule: "FREQ=DAILY;BYHOUR=9,18",
    },
  });
  const briefs = new ConciergeBriefSchedules({
    settings: store,
    routines,
    routineRuns,
    engine: { activate: async () => {}, deactivate: async () => {} },
    ownerOfChat: async () => null,
    timezone: async () => "UTC",
  });
  /** What each mailbox says of itself now, by its connection. */
  const mailboxes = new Map<string, MailStatus>([["c-google", { status: "ready", account: ME }]]);
  const connectedAt = new Map([
    ["c-google", OLD],
    ["c-microsoft", OLD],
  ]);
  const watch = { fails: false };
  const sources = createWatchSources(() =>
    [...mailboxes].map(([connectionId, status]) => ({
      kind: connectionId === "c-google" ? ("google" as const) : ("microsoft" as const),
      label: connectionId === "c-google" ? "Gmail" : "Outlook",
      connectionId,
      status: async () => status,
      listen: async () =>
        watch.fails
          ? { ok: false as const, error: "no relay" }
          : { ok: true as const, release: async () => {} },
    })),
  );
  const said: string[] = [];
  const saying = { fails: false };
  const service = {
    attachFollowing(following: ConciergeFollowing) {
      this.following = following;
    },
    following: null as ConciergeFollowing | null,
    ensureChatId: async () => "concierge",
    conciergeChat: async (id: string) => ({ id, name: "Main chat", main: true }),
    ownerOfChat: async () => "guardian",
    language: async () => options.language ?? null,
    sayAsRome: async (_chat: string, part: { content: string }) => {
      if (saying.fails) throw new Error("the chat did not answer");
      said.push(part.content);
      return "id";
    },
  };
  const concierge = service as unknown as ConciergeService;
  const following = startFollowing(concierge, {
    settings: store,
    items: new ConciergeFollowItemsRepository(db),
  } as unknown as FollowingDeps);
  const follows = startServiceFollows(concierge, following, {
    sources,
    composio: { list: async () => [], connected: () => null } as unknown as ComposioServices,
    actions: { register: () => {} },
    connections: async () => [],
    callingChat: () => null,
    refreshed: createMailDefaults({
      settings: store,
      sources,
      briefs,
      executions,
      connectedAt: (id) => connectedAt.get(id),
      service: concierge,
    }),
  });
  closes.push(() => {
    follows.stop();
    following.stop();
  });
  return {
    /** What boot and every change of a mailbox's connection do. */
    refresh: follows.refresh,
    following: () => service.following!,
    /** The mailboxes the guardian gets alerts from. */
    followed: async () =>
      Object.entries((await readFollowing(store)).follows.guardian ?? {})
        .filter(([, setting]) => !setting.off && setting.now && setting.digest)
        .map(([source, { target }]) => `${source} ${target}`),
    briefsOn: async () => (await routines.findById(routineId))?.enabled,
    briefs,
    settings,
    store,
    mailboxes,
    connectedAt,
    watch,
    said,
    saying,
    executions,
    routineRuns,
    routineId,
  };
}

const GMAIL = `google ${ME}`;

describe("a mailbox connected before alerts started by themselves", () => {
  it("gets briefs and alerts once, and the guardian reads it once", async () => {
    const s = await setup();
    await Promise.all([s.refresh(), s.refresh()]);
    expect(await s.briefsOn()).toBe(true);
    expect(await s.followed()).toEqual([GMAIL]);
    expect(s.said).toHaveLength(1);
    expect(s.said[0]).toContain("09:00 and 18:00");
    expect(s.said[0]).toContain("Mail alerts are now on for Gmail");
  });

  it("stays off when the guardian turns both off afterwards", async () => {
    const s = await setup();
    await s.refresh();
    await s.briefs.configure("guardian", false);
    await s.following().unfollow("google", ME);
    await s.refresh();
    expect(await s.briefsOn()).toBe(false);
    expect(await s.followed()).toEqual([]);
    expect(s.said).toHaveLength(1);
  });

  it("reads in the guardian's language", async () => {
    const s = await setup({ language: "zh-CN" });
    await s.refresh();
    expect(s.said[0]).toContain("每日简报已为你开启，每天 09:00、18:00");
    expect(s.said[0]).toContain("Gmail 的邮件提醒已为你开启");
  });

  it("changes nothing while no mailbox works, and starts when one does", async () => {
    const s = await setup();
    s.mailboxes.set("c-google", { status: "not_connected", reason: "Reconnect it." });
    await s.refresh();
    expect(await s.briefsOn()).toBe(false);
    expect(s.settings.has(MAIL_DEFAULTS_KEY)).toBe(false);
    s.mailboxes.set("c-google", { status: "ready", account: ME });
    await s.refresh();
    expect(await s.briefsOn()).toBe(true);
    expect(await s.followed()).toEqual([GMAIL]);
  });

  it("settles a broken mailbox beside a working one later, on its own", async () => {
    const s = await setup();
    s.mailboxes.set("c-microsoft", { status: "error", reason: "It did not answer." });
    await s.refresh();
    s.mailboxes.set("c-microsoft", { status: "ready", account: "me@work.com" });
    await s.refresh();
    expect(await s.followed()).toEqual([GMAIL, "microsoft me@work.com"]);
    expect(s.said[1]).toBe(
      'Mail alerts are now on for Outlook: I\'ll tell you when important mail arrives. Say "stop mail alerts" to turn them off.',
    );
  });

  it("tries a follow that failed again, and says nothing of it before", async () => {
    const s = await setup();
    s.watch.fails = true;
    await s.refresh();
    expect(s.said[0]).not.toContain("Mail alerts");
    s.watch.fails = false;
    await s.refresh();
    expect(await s.followed()).toEqual([GMAIL]);
    expect(s.said[1]).toContain("Mail alerts are now on for Gmail");
  });

  it("says a notice that failed again, and turns nothing on twice", async () => {
    const s = await setup();
    s.saying.fails = true;
    await s.refresh();
    expect(await s.followed()).toEqual([GMAIL]);
    await s.briefs.configure("guardian", false);
    s.saying.fails = false;
    s.mailboxes.set("c-google", { status: "not_connected", reason: "Reconnect it." });
    await s.refresh();
    await s.refresh();
    expect(s.said).toHaveLength(1);
    expect(s.said[0]).toContain("Mail alerts are now on for Gmail");
    expect(await s.briefsOn()).toBe(false);
  });
});

describe("what the guardian turned off", () => {
  it("keeps briefs paused after a recorded pause or a paused digest", async () => {
    for (const plan of [
      { pausedByOwner: true },
      { old: [{ id: "gone", key: "concierge-digest:09:00", enabled: false, trigger: {} }] },
    ]) {
      const s = await setup({ plan });
      await s.refresh();
      expect(await s.briefsOn()).toBe(false);
      expect(s.said[0]).not.toContain("Daily briefs");
    }
  });

  it("keeps a pause that comes while briefs start", async () => {
    const s = await setup();
    await Promise.all([
      s.briefs.startUnlessPaused("guardian"),
      s.briefs.configure("guardian", false),
    ]);
    expect(await s.briefsOn()).toBe(false);
  });

  it("keeps briefs paused once one ever ran", async () => {
    const s = await setup();
    await s.routineRuns.create({
      routineId: s.routineId,
      executionId: "run",
      status: "success",
    });
    await s.refresh();
    expect(await s.briefsOn()).toBe(false);
  });

  it("keeps alerts off after an off setting, a stop in chat or a follow gone since the upgrade", async () => {
    const off = await setup();
    off.settings.set("conciergeFollowSettings", {
      guardian: { google: { now: true, digest: true, off: true, target: ME, chat: null } },
    });
    const asked = await setup();
    await asked.executions.create({
      actionName: "core:concierge_unfollow",
      status: "success",
      args: { source: "gmail", target: ` ${ME} ` },
    });
    const gone = await setup({
      legacyFollows: [{ source: "google", target: ME, account: ME, kinds: ["new_mail"] }],
    });
    for (const s of [off, asked, gone]) {
      await s.refresh();
      expect(await s.followed()).toEqual([]);
      expect(await s.briefsOn()).toBe(true);
    }
  });

  it("keeps alerts off after a follow asked for in chat and stopped from Tasks", async () => {
    const s = await setup();
    await s.executions.create({
      actionName: "core:concierge_follow",
      status: "success",
      args: { source: "google" },
      createdAt: OLD,
    });
    for (let i = 0; i < 60; i++)
      await s.executions.create({ actionName: "core:concierge_follow", status: "error" });
    await s.refresh();
    expect(await s.followed()).toEqual([]);
  });

  it("keeps alerts off after an answer to the card that offered them, and not after none", async () => {
    for (const [outcome, followed] of [
      ["skipped", []],
      ["accepted", []],
      ["open", [GMAIL]],
    ] as const) {
      const s = await setup({ offers: [{ connectionId: "c-before", kind: "google", outcome }] });
      await s.refresh();
      expect(await s.followed()).toEqual(followed);
    }
  });

  it("starts alerts as new ones when the choice was about another mailbox", async () => {
    const other = "other@gmail.com";
    const s = await setup({
      legacyFollows: [{ source: "google", target: other, account: other, kinds: ["new_mail"] }],
    });
    s.settings.set("conciergeFollowSettings", {
      guardian: {
        google: { now: false, digest: true, off: true, target: other, chat: "topic", createdAt: 1 },
      },
    });
    await s.refresh();
    expect(await s.followed()).toEqual([GMAIL]);
    const { follows } = await readFollowing(s.store);
    expect(follows.guardian?.google?.chat).toBeNull();
    expect(follows.guardian?.google?.createdAt).toBeGreaterThan(1);
  });

  it("starts alerts when the stop failed", async () => {
    const s = await setup();
    await s.executions.create({
      actionName: "core:concierge_unfollow",
      status: "error",
      args: { source: "google" },
    });
    await s.refresh();
    expect(await s.followed()).toEqual([GMAIL]);
  });

  it("leaves a mailbox that a member follows, or was offered, out of the guardian's chat", async () => {
    const follows = await setup();
    await follows.following().follow({ source: "google" }, "visitor:dan");
    const offered = await setup({
      offers: [{ kind: "google", owner: "visitor:dan", outcome: "open" }],
    });
    for (const s of [follows, offered]) {
      await s.refresh();
      expect(await s.followed()).toEqual([]);
    }
  });

  it("leaves out a mailbox that a member follows meanwhile", async () => {
    const s = await setup();
    await Promise.all([s.refresh(), s.following().follow({ source: "google" }, "visitor:dan")]);
    expect(await s.followed()).toEqual([]);
  });

  it("leaves a mailbox connected later to what connecting it turned on", async () => {
    const s = await setup();
    s.connectedAt.set("c-google", new Date(CUTOFF + 1));
    await s.refresh();
    expect(await s.followed()).toEqual([]);
  });
});

it("says nothing to a Rome where both are on already", async () => {
  const s = await setup();
  await s.briefs.configure("guardian", true);
  await s.following().follow({ source: "google" });
  await s.refresh();
  expect(s.said).toEqual([]);
  expect(await s.followed()).toEqual([GMAIL]);
});
