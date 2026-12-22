import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { ConnectionRegistry } from "../connections/index.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { SourceRecordsRepository } from "../db/repositories/source-records.js";
import { collectMailRecord } from "./index.js";

describe("mail collection", () => {
  let db: TestDb;
  let records: SourceRecordsRepository;
  beforeEach(() => {
    db = createTestDb();
    records = new SourceRecordsRepository(db.db);
  });
  afterEach(() => db.close());
  const event = {
    messageId: "m1",
    connectionId: "exact",
    actor: "sender",
    subject: "hello",
    excerpt: "preview",
    occurredAt: 1000,
  };
  it("stores no mail published before its connection was made", () => {
    const made = new Date("2026-12-16T12:00:00Z");
    const connections = {
      get: () => ({
        connectionKind: "google",
        state: () => "working",
        createdAt: made,
      }),
    } as unknown as Pick<ConnectionRegistry, "get">;
    const before = new Date(made.getTime() - 1);
    expect(
      collectMailRecord(records, connections, "google", "me@example.test", event, before),
    ).toBeNull();
    expect(records.query().records).toEqual([]);
    expect(
      collectMailRecord(records, connections, "google", "me@example.test", event, made),
    ).not.toBeNull();
  });
});
