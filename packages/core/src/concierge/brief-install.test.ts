import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import {
  ConciergeFollowItemsRepository,
  type FollowItemInput,
} from "../db/repositories/concierge-follow-items.js";
import { ConciergeBriefsRepository } from "../db/repositories/concierge-briefs.js";
import { runWithSessionActor, withoutSessionActor } from "../access/session-actor.js";
import { actionExecutionContext } from "../apps/actions/context.js";
import { type BriefInstallDeps, prepareConciergeBriefs } from "./brief-install.js";
import { BRIEF_ACTION, briefRoutineKey } from "./brief-schedules.js";
import type { ConciergeService, SystemTurnOptions } from "./service.js";
import type { Action } from "../apps/actions/types.js";
import { type BriefCandidate, briefFingerprint } from "./brief.js";

/** The chosen items' words, each marked with its ref from the run's prompt. */
function marked(prompt: string, choice: { id: string; text: string }[]): string {
  const { candidates } = JSON.parse(prompt.split("\n\n").at(-1)!) as {
    candidates: { id: string; ref: string }[];
  };
  const refs = new Map(candidates.map((item) => [item.id, item.ref]));
  return choice.map((item) => `[${item.text}](${refs.get(item.id) ?? "item:0"})`).join(" ");
}

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
  rs.useRealTimers();
});
async function setup(
  existing = false,
  chats: { id: string; owner: string }[] = [],
  pausedDigest?: string,
  digestTimes?: string[],
) {
  rs.useFakeTimers();
  rs.setSystemTime(new Date("2026-12-15T17:00:00Z"));
  const test = createTestDb();
  closes.push(test.close);
  const routines = new RoutinesRepository(test.db);
  if (pausedDigest) {
    await routines.create({
      name: "Digest",
      key: `concierge-digest:${pausedDigest}`,
      actionName: "core:concierge_digest",
      args: {},
      enabled: false,
      createdBy: { kind: "anonymous" },
      trigger: {
        type: "schedule",
        rrule: "FREQ=DAILY",
        localTime: pausedDigest,
        tzid: "America/Los_Angeles",
        tzMode: "floating",
      },
    });
  }
  const mail = new ConciergeFollowItemsRepository(test.db);
  const repository = new ConciergeBriefsRepository(test.db);
  const settings = new Map<string, unknown>();
  settings.set("conciergeFollowing", {
    follows: [
      {
        source: "google",
        target: "me",
        owner: "guardian",
        kinds: ["new_mail"],
        delivery: { now: true, digest: true },
      },
    ],
  });
  if (digestTimes) settings.set("conciergeFollowing", { follows: [], digestTimes });
  if (existing) settings.set("system.lastBootedVersion", "1.1.270");
  const actions: Action[] = [];
  const messages = new Map<string, { content: string; role: "assistant" }>();
  const turns: SystemTurnOptions[] = [];
  const prompts: string[] = [];
  const pool = {
    calendar: [] as BriefCandidate[],
    choice: [] as { id: string; fingerprint: string; text: string }[],
    quietUntil: null as number | null,
    tasks: [] as unknown[],
    statuses: new Map(),
    calendarZones: [] as (string | undefined)[],
  };
  const sayAsRome = rs.fn<ConciergeService["sayAsRome"]>(async () => "notice");
  const service = {
    sayAsRome,
    language: async () => "zh-CN",
    briefPublisher: null,
    briefSchedules: null,
    deliverImportant: null,
    deps: {
      webchatRepo: {
        listSessions: async () => chats,
        getSession: async () => null,
        getReplyTarget: async (_chat: string, id: string) => messages.get(id) ?? null,
        addBackendMessage: async (
          _chat: string,
          _turn: string,
          parts: { content: string }[],
          options: { id: string },
        ) => {
          messages.set(options.id, { content: parts[0]!.content, role: "assistant" });
          return { id: options.id };
        },
      },
      tasks: {
        repo: { listForAgent: async () => pool.tasks },
        statusOf: async () => pool.statuses,
      },
      messages: { recent: async () => ({ messages: [], older: null }) },
    },
    following: { quietUntil: async () => pool.quietUntil },
    ownerOfChat: async () => "guardian",
    ownerOfLiveChat: async (id: string) =>
      chats.find((chat) => chat.id === id)?.owner ?? "guardian",
    ensureChatId: async () => "main",
    findChatId: async () => "main",
    said: () => {},
    runSystemTurn: async (_chat: string, _prompt: string, options: SystemTurnOptions) => {
      turns.push(options);
      prompts.push(_prompt);
      await (service as unknown as ConciergeService).briefPublisher!.publish(
        String(options.sharedContext?.conciergeBriefRun),
        "main",
        { text: marked(_prompt, pool.choice), items: pool.choice },
        async (text, id) => {
          messages.set(id, { role: "assistant", content: text });
          return id;
        },
      );
      return true;
    },
  } as unknown as ConciergeService;
  const deps: BriefInstallDeps = {
    settings: {
      get: (async (key: string) => settings.get(key) ?? null) as never,
      set: async (key, value) => {
        settings.set(key, value);
      },
    },
    routines,
    routineRuns: new RoutineRunsRepository(test.db),
    mail,
    repository,
    engine: { activate: async () => {}, deactivate: async () => {} },
    actions: {
      register: (action) => {
        actions.push(action);
      },
    },
    timezone: async () => "America/Los_Angeles",
    connections: async () =>
      existing
        ? [{ id: "legacy-gmail", state: "working", kindLabel: "Gmail", connectionKind: "google" }]
        : [],
    calendar: async (context) => {
      pool.calendarZones.push(context.timeZone);
      return pool.calendar;
    },
  };
  const boot = () => prepareConciergeBriefs(service, deps);
  const prepared = await boot();
  await prepared.apply();
  const fire = (slot = "morning") =>
    actions
      .find((action) => action.config.name === BRIEF_ACTION)!
      .execute({ owner: "guardian", slot }, {} as never);
  return {
    service,
    settings,
    routines,
    mail,
    repository,
    messages,
    turns,
    prompts,
    pool,
    fire,
    prepared,
    actions,
    sayAsRome,
    restart: async () => (await boot()).apply(),
  };
}

describe("proactive brief installation and exits", () => {
  it("starts guardian briefs on an upgrade without opting existing mailboxes in", async () => {
    const old = await setup(true);
    expect(old.settings.get("mailAutoFollow:guardian:legacy-gmail")).toMatchObject({
      outcome: "legacy",
    });
    expect((await old.routines.findByKey(briefRoutineKey("guardian", "morning")))?.enabled).toBe(
      true,
    );
    expect(old.sayAsRome).not.toHaveBeenCalled();
  });
  it("keeps custom times paused after the last follow and digest routine are gone", async () => {
    const s = await setup(true, [], undefined, ["08:00"]);
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toMatchObject({
      enabled: false,
      trigger: { localTime: "08:00" },
    });
    expect(s.sayAsRome).not.toHaveBeenCalled();
    expect(await s.service.briefSchedules!.configure("guardian", true)).toEqual({
      enabled: true,
      times: ["08:00"],
    });
  });
  it("keeps a complex saved cadence paused until the guardian picks brief times", async () => {
    const s = await setup(true, [], undefined, ["08:00", "11:00", "18:00"]);
    await expect(s.service.briefSchedules!.configure("guardian", true)).rejects.toThrow(
      "morning occurrence",
    );
    expect(await s.service.briefSchedules!.configure("guardian", undefined)).toEqual({
      enabled: false,
      times: ["08:00", "11:00", "18:00"],
    });
  });
  it("keeps an enabled schedule even with an old pause question on record", async () => {
    const s = await setup(true);
    await s.service.briefSchedules!.configure("guardian", true, ["07:15"]);
    s.settings.set("conciergeBriefPauseAsked:guardian", true);
    await s.restart();
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toMatchObject({
      enabled: true,
      trigger: { localTime: "07:15" },
    });
    expect(s.sayAsRome).not.toHaveBeenCalled();
  });
  it("stays paused without asking again when only the question flag survives", async () => {
    const s = await setup(true);
    const key = briefRoutineKey("guardian");
    const row = await s.routines.findByKey(key);
    await s.routines.deleteIfNoActiveRuns(row!.id);
    s.settings.delete("conciergeBriefs");
    s.settings.set("conciergeBriefPauseAsked:guardian", true);
    await s.restart();
    expect(await s.routines.findByKey(key)).toMatchObject({ enabled: false });
    expect(s.sayAsRome).not.toHaveBeenCalled();
  });
  it("never opens an empty new-owner turn", async () => {
    const fresh = await setup();
    await fresh.fire();
    expect(fresh.turns).toHaveLength(0);
    expect(fresh.messages.size).toBe(0);
  });
  it("keeps an unexplained pause and its times without asking on restart", async () => {
    const s = await setup(true);
    await s.service.briefSchedules!.configure("guardian", false, ["07:30"]);
    const state = s.settings.get("conciergeBriefs") as {
      owners: { guardian: { pausedByOwner?: boolean } };
    };
    delete state.owners.guardian.pausedByOwner;
    await s.restart();
    await s.restart();
    expect(s.sayAsRome).not.toHaveBeenCalled();
    expect(s.settings.has("conciergeBriefPauseAsked:guardian")).toBe(false);
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toMatchObject({
      enabled: false,
      trigger: { localTime: "07:30" },
    });
  });
  it("preserves a paused routine even if the saved plan is missing", async () => {
    const s = await setup();
    await s.service.briefSchedules!.configure("guardian", false, ["07:15", "19:30"]);
    s.settings.delete("conciergeBriefs");
    await s.restart();
    expect(await s.service.briefSchedules!.configure("guardian", undefined)).toEqual({
      enabled: false,
      times: ["07:15", "19:30"],
    });
    expect(s.sayAsRome).not.toHaveBeenCalled();
  });
  it("keeps a guardian digest without a creator and remembers its migration across plan loss", async () => {
    const s = await setup(true, [], "08:00");
    const daily = () => s.routines.findByKey(briefRoutineKey("guardian"));
    expect(await daily()).toMatchObject({ enabled: false, trigger: { localTime: "08:00" } });
    expect(s.settings.get("conciergeBriefMigrationIntro:guardian")).toBe(true);
    expect(s.sayAsRome).toHaveBeenCalledTimes(1);
    expect(s.sayAsRome).toHaveBeenCalledWith(
      "main",
      expect.anything(),
      "brief-migration:1:guardian",
    );
    s.sayAsRome.mockClear();
    s.settings.delete("conciergeBriefs");
    await s.restart();
    expect(s.sayAsRome).not.toHaveBeenCalled();
    expect(await daily()).toMatchObject({ enabled: false, trigger: { localTime: "08:00" } });
  });
  it("keeps a surviving evening routine paused without asking", async () => {
    const s = await setup(true, [], "18:00");
    s.settings.delete("conciergeBriefs");
    s.settings.delete("conciergeBriefMigrationIntro:guardian");
    s.sayAsRome.mockClear();
    await s.restart();
    await s.restart();
    expect(s.sayAsRome).not.toHaveBeenCalled();
    expect(s.settings.has("conciergeBriefPauseAsked:guardian")).toBe(false);
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toMatchObject({
      enabled: false,
      trigger: { localTime: "18:00" },
    });
  });
  it("keeps a requested pause across time changes and restarts without asking", async () => {
    const s = await setup();
    await s.service.briefSchedules!.configure("guardian", false);
    await s.service.briefSchedules!.configure("guardian", undefined, ["08:30"]);
    await s.restart();
    expect(s.sayAsRome).not.toHaveBeenCalled();
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toMatchObject({
      enabled: false,
      trigger: { localTime: "08:30" },
    });
  });
  it("makes a brief routine at boot only for the guardian, not for other chat owners", async () => {
    const s = await setup(true, [
      { id: "main", owner: "guardian" },
      { id: "ann-main", owner: "visitor:ann" },
    ]);
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toMatchObject({
      enabled: true,
    });
    expect(await s.routines.findByKey(briefRoutineKey("visitor:ann"))).toBeNull();
    // Mail follows stay seeded for every owner who had a chat.
    expect(s.settings.get("mailAutoFollow:visitor:ann:legacy-gmail")).toMatchObject({
      outcome: "legacy",
    });
  });
  it("runs selected calendar facts in a passive Concierge turn with a code-bound publisher", async () => {
    const s = await setup();
    s.pool.calendar = [
      {
        id: "event:1",
        source: "calendar",
        owner: "guardian",
        fingerprint: "v1",
        firstObservedAt: Date.now(),
        title: "Review",
        facts: "Review at noon",
        allowed: true,
      },
    ];
    s.pool.choice = [{ id: "event:1", fingerprint: "v1", text: "Your review is at noon." }];
    expect(await s.fire()).toMatchObject({ status: "ok" });
    expect(s.turns[0]).toMatchObject({ quiet: true, pushLevel: "passive" });
    expect(typeof s.turns[0]?.sharedContext?.conciergeBriefRun).toBe("string");
    expect(s.messages.size).toBe(1);
  });
  it("pauses actual routines and holds a quiet-hours run in a durable dated routine", async () => {
    const s = await setup();
    s.pool.quietUntil = Date.now() + 60 * 60_000;
    expect(await s.fire()).toMatchObject({ status: "ok", data: { heldUntil: s.pool.quietUntil } });
    const held = (await s.routines.findAll()).find((row) =>
      row.key?.startsWith("concierge-brief-held:"),
    );
    expect(held?.trigger).toMatchObject({
      type: "schedule",
      date: "2026-12-15",
      localTime: "10:00",
    });
    await s.service.briefSchedules!.configure("guardian", false);
    expect(await s.fire()).toMatchObject({ status: "ok", data: { skipped: "paused" } });
    expect(s.turns).toHaveLength(0);
  });
  it("uses one told ledger for immediate mail and the following brief", async () => {
    const s = await setup();
    const [mail] = await s.mail.add(
      [
        {
          eventId: "google:me:1",
          source: "google",
          target: "me",
          kind: "new_mail",
          decision: "important",
          reason: "needs reply",
          line: "Alex asks for an answer",
        },
      ],
      new Date(),
    );
    s.pool.choice = [
      {
        id: "mail:google:me:1",
        fingerprint: briefFingerprint({
          title: "Open",
          facts: "Alex asks for an answer",
          url: undefined,
        }),
        text: "Alex asks for your answer.",
      },
    ];
    await s.service.deliverImportant!([mail!], "guardian", "main");
    expect(s.turns[0]?.pushLevel).toBe("active");
    expect(s.messages.size).toBe(1);
    await s.fire();
    expect(s.messages.size).toBe(1);
    expect(s.turns).toHaveLength(1);
    expect(await s.mail.owedToDigest()).toEqual([]);
  });
});

it("delivers a retired source's queued items only with its saved delivery permission, and respects revocation", async () => {
  const s = await setup();
  s.settings.set("conciergeRetiredDelivery", {
    follows: [
      {
        source: "github",
        target: "acme/app",
        owner: "guardian",
        kinds: ["review_requested"],
        delivery: { now: false, digest: true },
      },
    ],
  });
  await s.mail.add(
    [
      {
        eventId: "retired-review",
        source: "github",
        target: "acme/app",
        kind: "review_requested",
        decision: "important",
        reason: "asked to review",
        line: "A pending review",
      },
    ],
    new Date(),
  );
  s.pool.choice = [
    {
      id: "mail:retired-review",
      fingerprint: briefFingerprint({
        title: "Open",
        facts: "A pending review",
        url: undefined,
      }),
      text: "Your pending review still needs attention.",
    },
  ];
  await s.fire();
  expect(s.messages.size).toBe(1);
  const off = await setup();
  off.settings.set("conciergeRetiredDelivery", { follows: [] });
  await off.mail.add(
    [
      {
        eventId: "retired-review",
        source: "github",
        target: "acme/app",
        kind: "review_requested",
        decision: "important",
        reason: "asked to review",
        line: "A pending review",
      },
    ],
    new Date(),
  );
  await off.fire();
  expect(off.messages.size).toBe(0);
  expect(off.turns).toHaveLength(0);
});

it("keeps actual now-published follow_items as later putOff evidence without resending the mail", async () => {
  const s = await setup();
  const line = "Launch deadline 2026-12-16T18:00:00-08:00";
  const [row] = await s.mail.add(
    [
      {
        eventId: "deadline",
        source: "google",
        target: "me",
        kind: "new_mail",
        decision: "important",
        triageStatus: "ok",
        reason: "deadline",
        line,
      },
    ],
    new Date(),
  );
  s.pool.choice = [
    {
      id: "mail:deadline",
      fingerprint: briefFingerprint({ title: "Open", facts: line, url: undefined }),
      text: line,
    },
  ];
  await s.service.deliverImportant!([row!], "guardian", "main");
  expect(await s.mail.owedToDigest("guardian")).toHaveLength(0);
  const waitingSince = Date.now() - 7200000;
  s.pool.tasks = [
    {
      owner: "guardian",
      conciergeChat: { id: "main", onConnection: false },
      row: {
        id: "launch",
        title: "Launch decision",
        createdAt: new Date(waitingSince),
        updatedAt: new Date(waitingSince),
        putOffAt: new Date(waitingSince + 1000),
        putOffWaitSince: waitingSince,
      },
    },
  ];
  s.pool.statuses.set("launch", { status: "needs_you", waitingSince, openWait: "Approve launch?" });
  s.pool.choice = [];
  await s.fire();
  expect(s.prompts).toHaveLength(2);
  const input = JSON.parse(s.prompts[1]!.split("\n\n").at(-1)!);
  expect(input.candidates.map((item: { id: string }) => item.id)).toEqual([
    `task:launch:wait:${waitingSince}`,
  ]);
  expect(input.evidence).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: "mail:deadline", evidenceOnly: true })]),
  );
  expect(s.messages.size).toBe(1);
});
it("uses the actual pinned routine zone for calendar and preserves a held resume instant when rezoning", async () => {
  const s = await setup();
  const row = await s.routines.findByKey(briefRoutineKey("guardian"));
  await s.routines.update(row!.id, {
    trigger: {
      ...(row!.trigger as import("../routines/types.js").ScheduleTrigger),
      tzMode: "fixed",
      tzid: "Asia/Tokyo",
    },
  });
  await s.fire();
  expect(s.pool.calendarZones).toContain("Asia/Tokyo");
  const held = await setup();
  held.pool.quietUntil = Date.now() + 3600000;
  await held.fire();
  await held.prepared.rezone("guardian", "Europe/London");
  const pending = (await held.routines.findAll()).find((row) =>
    row.key?.startsWith("concierge-brief-held:"),
  );
  expect(pending?.trigger).toMatchObject({
    tzid: "Europe/London",
    date: "2026-12-15",
    localTime: "18:00",
  });
  expect(pending?.args).toMatchObject({ resumeAt: held.pool.quietUntil });
});

it("keeps a late occurrence's intended slot/date but collects facts available at the real firing time", async () => {
  const s = await setup();
  rs.setSystemTime(new Date("2026-12-15T23:00:00Z"));
  s.pool.calendar = [
    {
      id: "event:late",
      owner: "guardian",
      source: "calendar",
      fingerprint: "v1",
      firstObservedAt: Date.now() - 1000,
      title: "Update",
      facts: "Updated after nine",
      allowed: true,
    },
  ];
  s.pool.choice = [{ id: "event:late", fingerprint: "v1", text: "Updated after nine" }];
  await s.actions
    .find((action) => action.config.name === BRIEF_ACTION)!
    .execute(
      { owner: "guardian", __triggerPayload: { scheduledTime: "2026-12-15T17:00:00Z" } },
      {} as never,
    );
  expect(s.messages.size).toBe(1);
  expect(s.turns[0]?.inputLabel).toBe("Morning brief");
  expect(JSON.parse(s.prompts[0]!.split("\n\n").at(-1)!).localDate).toBe("2026-12-15");
});

it("runs the brief for its owner only, and for no community account, which owns nothing", async () => {
  const s = await setup();
  const community = {
    kind: "community" as const,
    account: { platform: "discord", id: "tao" },
    installationId: "inst-1",
    role: "member" as const,
  };
  expect(await runWithSessionActor(community, () => s.fire())).toEqual({
    status: "error",
    error: "Only the owner of the brief runs it",
  });
  const member = { kind: "visitor" as const, accountId: "ada", email: "ada@example.com" };
  expect(await runWithSessionActor(member, () => s.fire())).toMatchObject({ status: "error" });
  expect(s.messages.size).toBe(0);
});

it("refuses an agent's action call a community account's turn made, with no request actor", async () => {
  const s = await setup();
  const actor = {
    kind: "community" as const,
    account: { platform: "discord", id: "tao" },
    installationId: "inst-1",
    role: "member" as const,
  };
  // As an agent's call runs: the turn clears the request's actor, and the
  // action engine names the turn's actor in the execution context.
  const result = await withoutSessionActor(() =>
    actionExecutionContext.run(
      { executionId: "e", rootExecutionId: "r", initiator: "agent:concierge", actor },
      () => s.fire(),
    ),
  );
  expect(result).toEqual({ status: "error", error: "Only the owner of the brief runs it" });
  expect(s.messages.size).toBe(0);
});

it("sweeps spent quiet-hours one-offs on the next run without deleting pending holds", async () => {
  const s = await setup();
  s.pool.quietUntil = Date.now() + 3600000;
  await s.fire();
  const held = (await s.routines.findAll()).find((row) =>
    row.key?.startsWith("concierge-brief-held:"),
  )!;
  await s.fire();
  expect(await s.routines.findById(held.id)).not.toBeNull();
  await s.routines.update(held.id, { enabled: false });
  s.pool.quietUntil = null;
  await s.fire();
  expect(await s.routines.findById(held.id)).toBeNull();
});

it("includes facts after an early custom morning occurrence in the evening brief", async () => {
  const s = await setup();
  await s.service.briefSchedules!.configure("guardian", true, ["07:30", "18:00"]);
  rs.setSystemTime(new Date("2026-12-16T02:00:00Z"));
  s.pool.calendar = [
    {
      id: "early",
      owner: "guardian",
      source: "calendar",
      fingerprint: "v1",
      firstObservedAt: Date.parse("2026-12-15T16:00:00Z"),
      title: "Update",
      facts: "Arrived at eight",
      allowed: true,
    },
  ];
  s.pool.choice = [{ id: "early", fingerprint: "v1", text: "Arrived at eight" }];
  await s.fire("evening");
  expect(s.messages.size).toBe(1);
});

describe("ordinary mail a scheduled brief left out", () => {
  const row = (eventId: string, extra: Partial<FollowItemInput> = {}): FollowItemInput => ({
    eventId,
    source: "google",
    target: "me",
    kind: "new_mail",
    decision: "digest",
    triageStatus: "ok",
    reason: "ordinary",
    line: eventId,
    ...extra,
  });
  const mixed = [
    row("told"),
    row("ordinary"),
    row("important", { decision: "important" }),
    row("failed", { triageStatus: "failed" }),
    row("unsure", { triageStatus: "unsure" }),
  ];
  const tell = (eventId: string) => ({
    id: `mail:${eventId}`,
    fingerprint: briefFingerprint({ title: "Open", facts: eventId, url: undefined }),
    text: eventId,
  });
  const shown = (prompt: string) =>
    (JSON.parse(prompt.split("\n\n").at(-1)!) as { candidates: { id: string }[] }).candidates.map(
      (item) => item.id,
    );
  const owed = async (s: Awaited<ReturnType<typeof setup>>) =>
    (await s.mail.owedToDigest()).map((item) => item.eventId).sort();

  it("never reaches the next brief, while important and unclassified mail does", async () => {
    const s = await setup();
    await s.mail.add(mixed, new Date());
    s.pool.choice = [tell("told")];
    expect(await s.fire()).toMatchObject({ status: "ok", data: { items: 1 } });
    expect(await owed(s)).toEqual(["failed", "important", "unsure"]);
    rs.setSystemTime(new Date("2026-12-16T17:00:00Z"));
    s.pool.choice = [];
    await s.fire();
    expect(shown(s.prompts[1]!).sort()).toEqual(["mail:failed", "mail:important", "mail:unsure"]);
  });
  it("is settled by an evening brief that chose silence, except mail from before its day", async () => {
    const s = await setup();
    await s.mail.add([row("overnight")], new Date("2026-12-15T10:00:00Z"));
    await s.mail.add(mixed, new Date("2026-12-15T20:00:00Z"));
    rs.setSystemTime(new Date("2026-12-16T02:00:00Z"));
    expect(await s.fire("evening")).toMatchObject({ status: "ok", data: { items: 0 } });
    expect(s.messages.size).toBe(0);
    expect(await owed(s)).toEqual(["failed", "important", "overnight", "unsure"]);
  });
  it("stays when the brief fails, and the retry sees it again", async () => {
    const s = await setup();
    await s.mail.add(mixed, new Date());
    const turn = s.service.runSystemTurn;
    s.service.runSystemTurn = async () => false;
    expect(await s.fire()).toMatchObject({ status: "error" });
    expect(await owed(s)).toHaveLength(mixed.length);
    s.service.runSystemTurn = turn;
    await s.fire();
    expect(shown(s.prompts[0]!)).toContain("mail:ordinary");
  });
  it("does not include mail that arrived while the brief was written", async () => {
    const s = await setup();
    await s.mail.add([row("ordinary")], new Date());
    const turn = s.service.runSystemTurn.bind(s.service);
    s.service.runSystemTurn = async (...args) => {
      await s.mail.add([row("late")], new Date());
      return turn(...args);
    };
    await s.fire();
    expect(await owed(s)).toEqual(["late"]);
  });
  it("stays when its follow's preference changed while the brief was written", async () => {
    const s = await setup();
    await s.mail.add([row("ordinary")], new Date());
    const turn = s.service.runSystemTurn.bind(s.service);
    s.service.runSystemTurn = async (...args) => {
      const stored = s.settings.get("conciergeFollowing") as { follows: object[] };
      s.settings.set("conciergeFollowing", {
        follows: stored.follows.map((follow) => ({
          ...follow,
          preference: "Always tell invoices",
        })),
      });
      return turn(...args);
    };
    await s.fire();
    expect(await owed(s)).toEqual(["ordinary"]);
  });
  it("stays when newer mail pushed it out and the brief was written again without it", async () => {
    const s = await setup();
    await s.mail.add([row("pushed-out")], new Date(Date.now() - 1000));
    await s.mail.add(
      Array.from({ length: 99 }, (_, index) => row(`new-${index}`)),
      new Date(),
    );
    s.pool.choice = [tell("pushed-out")];
    const turn = s.service.runSystemTurn.bind(s.service);
    s.service.runSystemTurn = async (...args) => {
      await s.mail.add([row("late")], new Date());
      await expect(turn(...args)).rejects.toThrow("Write the message again without them");
      s.pool.choice = [];
      return turn(...args);
    };
    expect(await s.fire()).toMatchObject({ status: "ok" });
    expect(await owed(s)).toEqual(["late", "pushed-out"]);
  });
  it("is not settled by an important-mail batch", async () => {
    const s = await setup();
    const items = await s.mail.add(mixed, new Date());
    await s.service.deliverImportant!(
      items.filter((item) => item.decision === "important"),
      "guardian",
      "main",
    );
    expect(await owed(s)).toHaveLength(mixed.length);
  });
});
