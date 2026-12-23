import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { FOLLOW_SETTINGS_KEY, readFollowing } from "../concierge/follow-settings.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { ConciergeFollowItemsRepository } from "./repositories/concierge-follow-items.js";
import { SettingsRepository } from "./repositories/settings.js";

const MIGRATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../drizzle/system/0194_drop_calendar_follow.sql",
);

describe("calendar follow removal migration", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  const migrate = () => {
    for (const statement of readFileSync(MIGRATION, "utf8").split("--> statement-breakpoint"))
      testDb.db.run(sql.raw(statement));
  };
  const setting = { now: true, digest: false, preference: null, chat: null };

  it("drops the calendar's follow and all it still held, and keeps the mailboxes'", async () => {
    const settings = new SettingsRepository(testDb.db);
    const items = new ConciergeFollowItemsRepository(testDb.db);
    const gmail = { ...setting, target: "me@example.com", preference: "Only invoices." };
    await settings.set(FOLLOW_SETTINGS_KEY, {
      guardian: { google: gmail, apple_calendar: { ...setting, off: true } },
      "visitor:ann": { google: setting },
    });
    const at = new Date();
    const kept = (source: string, eventId: string) => ({
      eventId,
      source,
      kind: "kind",
      target: "",
      decision: "important" as const,
      reason: "because",
      line: eventId,
    });
    for (const [source, id] of [
      ["apple_calendar", "apple_calendar:change:1"],
      ["google", "google:me@example.com:1"],
    ] as const) {
      items.receive("guardian", id, { id, source }, at);
      await items.add([kept(source, `${id}-owed`)], at);
    }

    migrate();

    expect((await readFollowing(settings)).follows).toEqual({
      guardian: { google: gmail },
      "visitor:ann": { google: setting },
    });
    expect(items.waiting(9).map((row) => row.eventId)).toEqual(["google:me@example.com:1"]);
    expect((await items.owedToConcierge()).map((item) => item.eventId)).toEqual([
      "google:me@example.com:1-owed",
    ]);
  });

  it("changes nothing where the calendar was never followed", async () => {
    const settings = new SettingsRepository(testDb.db);
    migrate();
    expect(await settings.get(FOLLOW_SETTINGS_KEY)).toBeNull();
    await settings.set(FOLLOW_SETTINGS_KEY, { guardian: { google: setting } });
    migrate();
    expect(await settings.get(FOLLOW_SETTINGS_KEY)).toEqual({ guardian: { google: setting } });
  });
});
