import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ActionResult, AppActionRuntimeDeps, AppDbContext } from "@rome-os/app-runtime";
import { createMailReadsRepository } from "../../db/repositories/mail-reads.js";
import { createRunsRepository } from "../../db/repositories/runs.js";
import { createAction } from "./index.js";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const config = {
  name: "get_mail",
  type: "custom",
  description: "Mail",
  complexity: "simple",
  speed: "slow",
  reliability: "high",
  sideEffects: "read-only",
} as const;

const NOW = Date.parse("2026-12-20T12:00:00Z");
const GMAIL = { connectionId: "g", kind: "google", label: "Gmail", account: "me@x.io" };
const OUTLOOK = { connectionId: "o", kind: "microsoft", label: "Outlook", account: "me@y.io" };
const mail = (id: string, thread: string, at = NOW - 1_000) => ({
  id,
  at,
  title: `Subject ${id}`,
  summary: "x".repeat(300),
  hints: { from: "Ana <ana@x.io>", addressedTo: "direct", byYou: false, thread, labels: ["bulk"] },
});

let sqlite: Database.Database;
beforeEach(() => {
  // Mailboxes list by the second, so a read ends at a whole one.
  rs.useFakeTimers({ toFake: ["Date"], now: NOW + 750 });
  sqlite = new Database(":memory:");
  migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_DIR });
});
afterEach(() => {
  rs.useRealTimers();
  sqlite.close();
});

const db = () => ({
  connection: drizzle(sqlite) as unknown as AppDbContext["connection"],
  tablePrefix: "dream",
  tableName: (name: string) => `dream__${name}`,
});

function action(answers: Record<string, (args: Record<string, unknown>) => ActionResult>) {
  const runAction = rs.fn(async (name: string, args: Record<string, unknown>) =>
    answers[name]!(args),
  );
  const deps = { appContext: { db: db(), runAction } } as unknown as AppActionRuntimeDeps;
  const run = async (args: Record<string, unknown>) => {
    const result = await createAction(config, deps).execute(args);
    if (result.status !== "ok") throw new Error(JSON.stringify(result));
    return result.data as {
      groups: { records: Record<string, unknown>[] }[];
      mailbox?: Record<string, unknown>;
      cursor: string | null;
      notRead?: unknown;
    };
  };
  return { run, runAction };
}
const ok = (data: unknown): ActionResult => ({ status: "ok", data });

describe("the mail a dream reads", () => {
  it("pages one mailbox after another, grouped by thread, and remembers each one it finished", async () => {
    const runId = createRunsRepository(db()).reserveDream(50, "running").id;
    const { run, runAction } = action({
      "core:pull_sources": () =>
        ok({
          sources: [
            { ...GMAIL, working: true },
            { ...OUTLOOK, working: true },
          ],
        }),
      "core:pull_list": ({ connectionId, cursor }) =>
        connectionId === "o"
          ? ok({ refs: [{ id: "o1", state: [], item: mail("o1", "t") }] })
          : cursor
            ? ok({ refs: [{ id: "g3", state: ["not-in-inbox"] }] })
            : ok({ refs: ["g1", "g2", "early"].map((id) => ({ id, state: [] })), next: "p2" }),
      "core:pull_read": ({ ids }) =>
        ok({
          items: (ids as string[]).map((id) =>
            mail(id, "t1", id === "early" ? NOW - 51 * 3_600_000 : undefined),
          ),
          left: [],
        }),
    });

    const first = await run({});
    expect(first.mailbox).toMatchObject({ connectionId: "g", source: "google" });
    expect(first.groups.map(({ records }) => records.map(({ id }) => id))).toEqual([["g1", "g2"]]);
    expect(first.groups[0]?.records[0]).toEqual({
      id: "g1",
      actorName: "Ana <ana@x.io>",
      subject: "Subject g1",
      excerpt: "x".repeat(200),
      occurredAt: new Date(NOW - 1_000).toISOString(),
      labels: ["bulk"],
      addressedTo: "direct",
      byYou: false,
    });
    const reads = createMailReadsRepository(db());
    rs.setSystemTime(NOW + 60_000);
    const second = await run({ cursor: first.cursor });
    expect(second.groups[0]?.records[0]).toMatchObject({ labels: ["not-in-inbox", "bulk"] });
    const third = await run({ cursor: second.cursor });
    expect(third).toMatchObject({ mailbox: { connectionId: "o" }, cursor: null });

    // Every page asks for the window the first one set.
    for (const [name, args] of runAction.mock.calls)
      if (name === "core:pull_list")
        expect(args).toMatchObject({
          since: "2026-12-18T10:00:00.000Z",
          until: "2026-12-20T12:00:00.000Z",
        });

    expect(reads.resumeFrom("google:me@x.io")).toEqual(new Date(NOW - 50 * 3_600_000));
    reads.learned(runId);
    expect(reads.resumeFrom("google:me@x.io")).toEqual(new Date(NOW));
    expect(reads.resumeFrom("microsoft:me@y.io")).toEqual(new Date(NOW));
  });

  it("names a mailbox it could not read, reads the others, and starts there again next time", async () => {
    const runId = createRunsRepository(db()).reserveDream(50, "running").id;
    const { run } = action({
      "core:pull_sources": () =>
        ok({
          sources: [
            { ...GMAIL, working: true },
            { ...OUTLOOK, working: true },
            { ...OUTLOOK, connectionId: "b", account: "old@y.io", working: false },
          ],
        }),
      "core:pull_list": ({ connectionId }) =>
        connectionId === "g"
          ? { status: "error", error: "not_working: reconnect" }
          : ok({ refs: [{ id: "o1", state: [], item: mail("o1", "t") }] }),
    });
    const page = await run({});
    expect(page).toMatchObject({
      mailbox: { connectionId: "o" },
      cursor: null,
      notRead: [
        { source: "Outlook (old@y.io)", reason: expect.stringContaining("reconnecting") },
        { source: "Gmail (me@x.io)", reason: "not_working: reconnect" },
      ],
    });
    const reads = createMailReadsRepository(db());
    reads.learned(runId);
    expect(reads.resumeFrom("google:me@x.io")).toBeNull();
    expect(reads.resumeFrom("microsoft:me@y.io")).toEqual(new Date(NOW));
  });
});
