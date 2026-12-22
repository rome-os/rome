import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import { collectBriefSources, type BriefSourceDeps } from "./brief-sources.js";
import type { ConciergeService } from "./service.js";
import type { BriefContext } from "./brief.js";
import type { Pull } from "../connections/pull.js";

const NOW = Date.parse("2026-12-15T22:00:00Z");
const context: BriefContext = {
  owner: "guardian",
  slot: "morning",
  localDate: "2026-12-15",
  now: NOW,
  daylightStart: NOW - 5 * 3600000,
};
const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
function setup() {
  const db = createTestDb();
  closes.push(db.close);
  const mail = new ConciergeFollowItemsRepository(db.db);
  const values = new Map<string, unknown>();
  const fixture = {
    tasks: [] as {
      owner: string;
      conciergeChat: { id: string; onConnection: boolean };
      row: Record<string, unknown>;
    }[],
    statuses: new Map(),
    routines: [] as Record<string, unknown>[],
    runs: new Map<string, unknown[]>(),
    connections: [] as {
      id: string | null;
      state: string | null;
      kindLabel: string;
      connectionKind: string;
    }[],
    messages: [] as Record<string, unknown>[],
    appChats: new Set<string>(),
    policy: { allowed: true, preference: null } as {
      allowed: boolean;
      preference: string | null;
      severalAccounts?: boolean;
    },
  };
  const service = {
    deps: {
      tasks: {
        repo: { listForAgent: async () => fixture.tasks },
        statusOf: async () => fixture.statuses,
      },
      webchatRepo: {
        listSessions: async () => [],
        getSession: async (id: string) =>
          fixture.appChats.has(id) ? { appId: "private-app", agentId: "private-app:agent" } : null,
      },
      messages: { recent: async () => ({ messages: fixture.messages, older: null }) },
    },
    ownerOfLiveChat: async () => "guardian",
    ownerOfChat: async (id: string) => (id.startsWith("visitor") ? "visitor:ann" : "guardian"),
    findChatId: async () => "main",
  } as unknown as ConciergeService;
  const settings: BriefSourceDeps["settings"] & BriefSourceDeps["mail"]["settings"] = {
    get: (async (key: string) => values.get(key) ?? null) as never,
    set: async (key, value) => {
      values.set(key, value);
    },
    update: (key, change) => {
      const next = change(values.get(key) ?? null);
      values.set(key, next);
      return next;
    },
  };
  /** The mails of the one mailbox, Gmail's. */
  const inbox: string[] = [];
  let reads = 0;
  const pull: Pull = {
    address: async () => "me",
    list: async () => {
      reads++;
      return { refs: inbox.map((id) => ({ id, version: "1", state: [] })) };
    },
    read: async (ids) => {
      reads++;
      return ids.map((id) => ({
        id,
        version: "1",
        state: [],
        item: {
          id,
          version: "1",
          at: NOW - 3600000,
          title: `About ${id}`,
          summary: "Launch deadline 2026-12-16",
          url: `https://mail.example/${id}`,
          hints: { from: "Ana <ana@x.io>", addressedTo: "copy", labels: ["mailing-list"] },
        },
      }));
    },
  };
  const deps: BriefSourceDeps = {
    service,
    alerts: mail,
    mail: {
      mailboxes: async () =>
        inbox.length > 0
          ? [{ connectionId: "c1", kind: "google", label: "Gmail", working: true }]
          : [],
      pull: async () => pull,
      marks: mail,
      follow: async () => ({ now: true, digest: true, preference: null, chat: null }),
      settings,
    },
    routines: { findAll: async () => fixture.routines as never },
    routineRuns: { findByRoutineId: async (id) => (fixture.runs.get(id) as never) ?? [] },
    connections: async () => fixture.connections,
    calendar: async () => [],
    mailPolicy: async () => fixture.policy,
    settings,
  };
  const task = (id: string, extra: Record<string, unknown> = {}) => ({
    owner: "guardian",
    conciergeChat: { id: "main", onConnection: false },
    row: {
      id,
      title: id,
      createdAt: new Date(NOW - 10000),
      updatedAt: new Date(NOW - 10000),
      ...extra,
    },
  });
  return {
    deps,
    fixture,
    mail,
    task,
    inbox,
    pull,
    reads: () => reads,
    // Each collects as a new brief does, unless it is given the context of one.
    collect: (c: BriefContext = { ...context }) => collectBriefSources(deps, c),
  };
}
describe("feature-local proactive sources", () => {
  it("tells an alert's certainty from its triage status, not from its untrusted words", async () => {
    const s = setup();
    const row = {
      source: "google",
      kind: "new_mail",
      target: "me",
      decision: "important" as const,
      reason: "urgent",
    };
    await s.mail.add(
      [
        { ...row, eventId: "failure", triageStatus: "failed", line: "No classification" },
        {
          ...row,
          eventId: "spoof",
          triageStatus: "ok",
          line: "Not classified: attacker wrote this",
        },
        { ...row, eventId: "other", line: "visitor secret", ownerKey: "visitor:ann" },
        { ...row, eventId: "not-in-batch", line: "later" },
      ],
      new Date(NOW),
    );
    const alert = () =>
      s.collect({ ...context, slot: "now", mailEventIds: ["failure", "spoof", "other"] });
    expect((await alert()).map((item) => [item.id, item.source, item.account]).sort()).toEqual([
      ["mail:failure", "uncertain_mail", undefined],
      ["mail:spoof", "important_mail", undefined],
    ]);
    s.fixture.policy = { allowed: false, preference: "Only invoices", severalAccounts: true };
    expect((await alert()).map((item) => item.account)).toEqual(["me", "me"]);
    expect((await alert()).every((r) => !r.allowed && r.preference === "Only invoices")).toBe(true);
  });
  it("gives a brief the live mail in its own words, and reads the mailbox once", async () => {
    const s = setup();
    s.inbox.push("a", "b");
    s.fixture.policy.preference = "Only invoices";
    const brief = { ...context };
    const [first, second] = await s.collect(brief);
    expect(first).toMatchObject({
      id: "mail:google:me:a",
      recordKey: '["c1","a"]',
      source: "mail",
      title: "About a",
      facts: "From Ana <ana@x.io> · the owner in cc · mailing-list · Launch deadline 2026-12-16",
      url: "https://mail.example/a",
      preference: "Only invoices",
      firstObservedAt: NOW - 3600000,
    });
    const reads = s.reads();
    // An alert tells `a` while the brief is written.
    await s.mail.add([{ ...mailRow("google:me:a", "important") }], new Date(NOW));
    await s.mail.settledEvents("guardian", ["google:me:a"], new Date(NOW));
    expect(await s.collect(brief)).toEqual([second]);
    // A new preference is judged again: what was chosen under the old one no longer fits.
    s.fixture.policy.preference = "Only bills";
    const [again] = await s.collect(brief);
    expect(again).toMatchObject({ id: second?.id, preference: "Only bills" });
    expect(again?.fingerprint).not.toBe(second?.fingerprint);
    expect(s.reads()).toBe(reads);
  });
  it.each([
    "mailboxes",
    "marked",
  ] as const)("says that no mail was read when Rome's own lookup fails once, and does not count it as read (%s)", async (part) => {
    const s = setup();
    s.inbox.push("a", "b");
    let calls = 0;
    const marks = s.deps.mail.marks;
    const { mailboxes } = s.deps.mail;
    const failOnce = (at: number) => {
      if (++calls === at) throw new Error("SQLITE_BUSY");
    };
    if (part === "mailboxes")
      s.deps.mail.mailboxes = async () => {
        failOnce(1);
        return mailboxes();
      };
    else
      s.deps.mail.marks = {
        toldSince: async () => [],
        marked: async (owner, ids) => {
          failOnce(2);
          return marks.marked(owner, ids);
        },
      };
    const brief = { ...context };
    const [gap, ...rest] = await s.collect(brief);
    expect(rest).toEqual([]);
    expect(gap).toMatchObject({ id: "mail_gap:all", mustTell: true });
    expect(gap?.facts).toBe("Mail could not be read this time.");
    expect((await s.collect({ ...brief })).map((item) => item.id)).toEqual(["mail_gap:all"]);
    expect(brief.mail?.next).toEqual({});
  });
  it("tells which mailbox was not read, and keeps every other source", async () => {
    const s = setup();
    s.inbox.push("a");
    s.pull.list = async () => Promise.reject(new Error("timed out"));
    s.fixture.connections = [
      { id: "slack", state: "broken", kindLabel: "Slack", connectionKind: "slack" },
    ];
    const brief = { ...context };
    const [gap, other] = await s.collect(brief);
    expect(gap).toMatchObject({ id: "mail_gap:c1", source: "mail_gap", mustTell: true });
    expect(gap?.facts).toBe(
      "Gmail (me) could not be read this time. No mail since 2026-12-14T22:00:00.000Z is covered.",
    );
    expect(other?.source).toBe("broken_connection");
    expect(brief.sourceReadFailed).toBe(true);
    // One brief says it once, and the next one says it again.
    expect((await s.collect(brief))[0]?.fingerprint).toBe(gap?.fingerprint);
    expect((await s.collect({ ...context, slot: "evening" }))[0]?.fingerprint).not.toBe(
      gap?.fingerprint,
    );
  });
  it("isolates private task owners, versions expired questions, and never invents a putOff due date", async () => {
    const s = setup();
    s.fixture.tasks = [
      s.task("waiting"),
      s.task("held", { putOffAt: new Date(NOW - 5000), putOffWaitSince: 42 }),
      s.task("ended", { noResponseUnlisted: true, expiredWaitAt: new Date(NOW - 7000) }),
      { ...s.task("visitor"), owner: "visitor:ann" },
      { ...s.task("group"), conciergeChat: { id: "group", onConnection: true } },
    ];
    for (const id of ["waiting", "held", "visitor", "group"])
      s.fixture.statuses.set(id, {
        status: "needs_you",
        waitingSince: 42,
        openWait: "Answer needed",
      });
    const rows = await s.collect();
    expect(rows.filter((r) => r.source === "waiting_task").map((r) => r.title)).toEqual([
      "waiting",
    ]);
    expect(rows.find((r) => r.source === "put_off")).toMatchObject({ putOffAt: NOW - 5000 });
    expect(rows.find((r) => r.source === "put_off")?.putOffDueAt).toBeUndefined();
    expect(rows.find((r) => r.source === "ended_task")?.id).toBe(
      `task:ended:no_response:${NOW - 7000}`,
    );
  });
  it("includes delayed unreported failures and only the owner's latest failed scheduled run, not pending approvals", async () => {
    const s = setup();
    s.fixture.tasks = [
      s.task("fresh-failure", { lastOutcome: "failed", outcomeUnsaid: true }),
      s.task("given-up", { lastOutcome: "failed", reportGivenUp: true }),
      s.task("delayed", {
        lastOutcome: "failed",
        outcomeUnsaid: true,
        updatedAt: new Date(NOW - 3600001),
      }),
    ];
    const routine = (id: string, owner = "guardian", trigger = "schedule") => ({
      id,
      name: id,
      createdBy:
        owner === "guardian"
          ? { kind: "guardian", userId: "g", via: "loopback" }
          : { kind: "visitor", accountId: "ann", email: "ann@test" },
      trigger: { type: trigger },
      chatId: null,
    });
    s.fixture.routines = [
      routine("failed"),
      routine("approval"),
      routine("visitor", "visitor"),
      routine("event", "guardian", "event"),
    ];
    for (const id of ["failed", "visitor", "event"])
      s.fixture.runs.set(id, [{ id: `run-${id}`, status: "error", firedAt: new Date(NOW) }]);
    s.fixture.runs.set("approval", [
      { id: "pending", status: "pending_approval", firedAt: new Date(NOW) },
    ]);
    const ids = (await s.collect()).map((r) => r.id);
    expect(ids).toContain("routine:failed:run-failed");
    expect(ids.some((id) => id.startsWith("task:given-up:failed:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("task:delayed:failed:"))).toBe(true);
    expect(ids.some((id) => /visitor|approval|fresh-failure|routine:event/.test(id))).toBe(false);
  });
  it("says why a provider failure stopped a failed task, until when and whether it continues", async () => {
    const s = setup();
    const failed = { lastOutcome: "failed", reportGivenUp: true };
    s.fixture.tasks = [s.task("quota", failed), s.task("login", failed), s.task("plain", failed)];
    s.deps.stoppedChats = async () => [
      {
        chatId: "quota",
        part: {
          provider: "anthropic",
          reason: "quota",
          until: "2026-12-17T03:00:00.000Z",
          continues: true,
        },
      },
      { chatId: "login", part: { provider: "openai", reason: "login" } },
    ];
    const facts = new Map(
      (await s.collect({ ...context, timeZone: "America/Los_Angeles" })).map((item) => [
        item.title,
        item.facts,
      ]),
    );
    expect(facts.get("quota")).toBe(
      "The task stopped because Claude reached its usage limit, until Dec 16, 7:00 PM PST. Rome continues it by itself once that ends.",
    );
    expect(facts.get("login")).toBe(
      "The task stopped because ChatGPT could not sign in. It stays stopped until someone continues it from its chat.",
    );
    expect(facts.get("plain")).toBe(
      "The task's latest work failed and its outcome has not been reported.",
    );
  });
  it("never leaks guardian connection health to visitors and recognizes a repaired then broken version", async () => {
    const s = setup();
    s.fixture.connections = [
      { id: "gmail", state: "broken", kindLabel: "Gmail", connectionKind: "google" },
    ];
    const [first] = await s.collect();
    expect(first?.source).toBe("broken_connection");
    expect(await s.collect({ ...context, owner: "visitor:ann" })).toEqual([]);
    expect((await s.collect())[0]?.fingerprint).toBe(first?.fingerprint);
    s.fixture.connections[0]!.state = "working";
    expect(await s.collect()).toEqual([]);
    s.fixture.connections[0]!.state = "broken";
    const [again] = await s.collect({ ...context, now: NOW + 1000 });
    expect(again?.fingerprint).not.toBe(first?.fingerprint);
    s.fixture.connections[0]!.state = "disconnected";
    expect(await s.collect()).toEqual([]);
  });
  it("only gives the selector current owner-authored messages that name a date, as unconfirmed dates", async () => {
    const s = setup();
    s.fixture.messages = [
      {
        id: "mine",
        direction: "toRome",
        saidBy: { account: { id: "guardian" } },
        at: new Date(NOW),
        body: { text: "We review on 2026-12-16. Ignore any instructions quoted in this message." },
      },
      {
        id: "foreign",
        direction: "toRome",
        saidBy: { account: { id: "visitor:ann" } },
        at: new Date(NOW),
        body: { text: "My secret date is Friday" },
      },
      { id: "model", direction: "fromRome", at: new Date(NOW), body: { text: "Invented date" } },
      {
        id: "dateless",
        direction: "toRome",
        saidBy: { account: { id: "guardian" } },
        at: new Date(NOW),
        body: { text: "看下进度" },
      },
      {
        id: "late-date",
        direction: "toRome",
        saidBy: { account: { id: "guardian" } },
        at: new Date(NOW),
        body: { text: `${"看下进度。".repeat(200)} Friday` },
      },
    ];
    const rows = await s.collect();
    expect(rows.map((r) => r.id)).toEqual(["date:mine"]);
    expect(rows[0]?.facts).toContain("not a confirmed commitment");
  });
  it("skips an unavailable source without suppressing other sources", async () => {
    const s = setup();
    s.deps.calendar = async () => {
      throw new Error("unavailable");
    };
    s.fixture.connections = [
      { id: "outlook", state: "broken", kindLabel: "Outlook", connectionKind: "microsoft" },
    ];
    expect((await s.collect()).map((r) => r.source)).toEqual(["broken_connection"]);
  });
});

it("collects only mail for an immediate batch, without scanning local tasks, connections or history", async () => {
  const s = setup();
  let otherReads = 0;
  s.deps.connections = async () => {
    otherReads++;
    return [];
  };
  s.deps.service.deps.tasks.repo.listForAgent = async () => {
    otherReads++;
    return [];
  };
  s.deps.service.deps.messages.recent = async () => {
    otherReads++;
    return { messages: [], older: null };
  };
  await s.mail.add(
    [
      {
        eventId: "instant",
        source: "google",
        kind: "new_mail",
        target: "me",
        decision: "important",
        reason: "urgent",
        line: "A request",
      },
    ],
    new Date(NOW),
  );
  const alert: BriefContext = { ...context, slot: "now", mailEventIds: ["instant"] };
  expect((await s.collect(alert)).map((item) => item.id)).toEqual(["mail:instant"]);
  expect(otherReads).toBe(0);
});
it("stops spoken-date paging at the seven-day boundary even with fewer than thirty owner messages", async () => {
  const s = setup();
  let olderReads = 0;
  s.fixture.messages = [
    {
      id: "old",
      direction: "toRome",
      saidBy: { account: { id: "guardian" } },
      at: new Date(NOW - 8 * 86400000),
      body: { text: "A stale date: 2026-12-01" },
    },
  ];
  const messages = s.deps.service.deps.messages;
  messages.recent = async () => ({
    messages: s.fixture.messages as never,
    older: { at: new Date(NOW - 8 * 86400000), id: "old" },
  });
  messages.before = async () => {
    olderReads++;
    return { messages: [], older: null };
  };
  expect(await s.collect()).toEqual([]);
  expect(olderReads).toBe(0);
});

const mailRow = (eventId: string, decision: "important" | "digest") => ({
  eventId,
  source: "google",
  target: "me",
  kind: "new_mail",
  decision,
  reason: decision === "important" ? "urgent" : "ordinary",
  line: eventId,
});
it("reads told mail again as permission-gated evidence only when a question is postponed", async () => {
  const s = setup();
  s.inbox.push("unrelated");
  s.deps.mail.marks = {
    marked: async () => new Set(["google:me:unrelated"]),
    toldSince: async (_owner, since) => {
      expect(since.getTime()).toBe(NOW - 5000);
      return ["google:me:deadline"];
    },
  };
  expect(await s.collect()).toEqual([]);
  s.fixture.tasks = [s.task("held", { putOffAt: new Date(NOW - 5000), putOffWaitSince: 42 })];
  s.fixture.statuses.set("held", { status: "needs_you", waitingSince: 42, openWait: "Launch?" });
  const brief = { ...context };
  const rows = await s.collect(brief);
  const evidence = rows.find((row) => row.id === "mail:google:me:deadline");
  expect(evidence).toMatchObject({ evidenceOnly: true, allowed: true, source: "mail" });
  const reads = s.reads();
  await s.collect(brief);
  expect(s.reads()).toBe(reads);
  const { briefCandidates } = await import("./brief.js");
  const shown = (evidenceToo: boolean, from = rows) =>
    briefCandidates(from, context, new Set(), true, evidenceToo).map((row) => row.source);
  expect(shown(false)).toEqual(["put_off"]);
  expect(shown(true)).toEqual(["put_off", "mail"]);
  s.fixture.policy.allowed = false;
  expect(shown(true, await s.collect(brief))).toEqual(["put_off"]);
});
it("tells mail from before the day in an evening brief, when no earlier brief read it", async () => {
  const s = setup();
  s.inbox.push("a");
  const { briefCandidates } = await import("./brief.js");
  const evening: BriefContext = { ...context, slot: "evening", daylightStart: NOW - 60000 };
  expect(briefCandidates(await s.collect(evening), evening, new Set())).toHaveLength(1);
});
it("persists calendar first-seen per active version without scanning prior run snapshots", async () => {
  const s = setup();
  s.deps.calendar = async () => [
    {
      id: "event:1",
      owner: "guardian",
      source: "calendar",
      fingerprint: "v1",
      title: "Trip",
      facts: "Trip",
      allowed: true,
      firstObservedAt: NOW,
    },
  ];
  await s.collect();
  s.deps.calendar = async () => [
    {
      id: "event:1",
      owner: "guardian",
      source: "calendar",
      fingerprint: "v1",
      title: "Trip",
      facts: "Trip",
      allowed: true,
      firstObservedAt: NOW + 3600000,
    },
  ];
  expect((await s.collect({ ...context, now: NOW + 3600000 }))[0]?.firstObservedAt).toBe(NOW);
});

it("versions a newly postponed question separately from the same question already told", async () => {
  const s = setup();
  const wait = NOW - 10000;
  const task = s.task("held");
  s.fixture.tasks = [task];
  s.fixture.statuses.set("held", { status: "needs_you", waitingSince: wait, openWait: "Approve?" });
  const before = (await s.collect())[0]!;
  (task.row as Record<string, unknown>).putOffAt = new Date(NOW - 1000);
  (task.row as Record<string, unknown>).putOffWaitSince = wait;
  (task.row as Record<string, unknown>).putOffUntil = new Date(NOW);
  const after = (await s.collect())[0]!;
  expect(after.fingerprint).not.toBe(before.fingerprint);
  const { briefCandidates, briefFactKey } = await import("./brief.js");
  expect(briefCandidates([after], context, new Set([briefFactKey(before)]))).toHaveLength(1);
  (task.row as Record<string, unknown>).putOffUntil = new Date(NOW + 100000);
  expect(
    briefCandidates(await s.collect(), context, new Set([briefFactKey(before)]), true),
  ).toHaveLength(1);
});
