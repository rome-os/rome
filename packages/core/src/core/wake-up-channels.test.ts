import { afterEach, describe, expect, it } from "@rstest/core";
import { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import {
  createTestDb,
  recordedConnectionKindOf,
  type TestDb,
  testAccountLinkOf,
} from "../test/helpers.js";
import { takesWakeUps } from "./wake-up-channels.js";

const NOW = new Date("2026-10-15T00:00:00.000Z");

describe("takesWakeUps", () => {
  let testDb: TestDb | undefined;
  afterEach(() => {
    testDb?.close();
    testDb = undefined;
  });

  it("reads a service's second channel, keyed by an opaque id, as that service", () => {
    testDb = createTestDb();
    const records = new ChannelRecordsRepository(testDb.db, testAccountLinkOf);
    records.claim(testDb.db, { id: "c1", connectionKind: "telegram" }, NOW, { id: "telegram" });
    const second = records.claim(testDb.db, { id: "c2", connectionKind: "telegram" }, NOW).id;
    const connectionKindOf = recordedConnectionKindOf(testDb.db);

    expect(second).not.toBe("telegram");
    expect(takesWakeUps(`${second}:42`, connectionKindOf)).toBe(true);
    expect(takesWakeUps("telegram:42", connectionKindOf)).toBe(true);
    expect(takesWakeUps("webchat:chat-1", connectionKindOf)).toBe(true);
    expect(takesWakeUps("slack:C1", connectionKindOf)).toBe(false);
  });

  it("takes wake-ups on Rome's own Slack and Discord apps, where the Concierge answers", () => {
    expect(takesWakeUps("slack_app:C1")).toBe(true);
    expect(takesWakeUps("discord_app:900")).toBe(true);
  });
});
