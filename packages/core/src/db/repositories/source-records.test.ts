import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { sql } from "drizzle-orm";
import { sourceRecords } from "../schema.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { SourceRecordsRepository, type SourceRecordInput } from "./source-records.js";

const mail = (messageId: string, connectionId = "c1"): SourceRecordInput => ({
  messageId,
  connectionId,
  source: "google",
  threadId: "thread",
  account: "me@example.test",
  actorName: "Sender",
  subject: "subject",
  excerpt: "preview",
  url: null,
  byYou: false,
  addressedTo: "direct",
  labels: [],
  occurredAt: new Date(1000),
});

describe("source records", () => {
  let test: TestDb;
  let repo: SourceRecordsRepository;
  beforeEach(() => {
    test = createTestDb();
    repo = new SourceRecordsRepository(test.db);
  });
  afterEach(() => test.close());

  it("bounds provider text and deduplicates within the exact connection", () => {
    const input = {
      ...mail("m1"),
      actorName: "a".repeat(100),
      subject: "s".repeat(250),
      excerpt: "e".repeat(400),
    };
    const row = repo.put(input)!;
    expect(row.actorName).toHaveLength(80);
    expect(row.subject).toHaveLength(200);
    expect(row.excerpt).toHaveLength(300);
    expect(repo.put(input)).toBeUndefined();
    expect(repo.put(mail("m1", "c2"))).toBeDefined();
    expect(repo.query().records).toHaveLength(2);
  });

  it("pages equal timestamps without gaps and filters before pagination", () => {
    for (let i = 0; i < 7; i++) repo.put(mail(String(i)));
    const first = repo.query({ limit: 3 });
    const second = repo.query({ limit: 3, cursor: first.cursor! });
    const third = repo.query({ limit: 3, cursor: second.cursor! });
    expect(
      new Set([...first.records, ...second.records, ...third.records].map((r) => r.recordKey)).size,
    ).toBe(7);
    expect(third.cursor).toBeNull();
    expect(repo.query({ sources: ["microsoft"] }).records).toHaveLength(0);
    expect(repo.query({ addressedTo: "copy" }).records).toHaveLength(0);
    expect(repo.query({ since: new Date(1001) }).records).toHaveLength(0);
  });

  it("caps each connection at 50,000 by deleting the oldest, not by time", () => {
    test.db.transaction((tx) => {
      for (let start = 0; start < 50_000; start += 500) {
        tx.insert(sourceRecords)
          .values(
            Array.from({ length: 500 }, (_, i) => ({
              ...mail(String(start + i)),
              recordKey: "seed-" + String(start + i).padStart(5, "0"),
              collectedAt: new Date(1000),
            })),
          )
          .run();
      }
    });
    repo.put({ ...mail("new"), occurredAt: new Date(2000) });
    expect(test.db.select({ n: sql<number>`count(*)` }).from(sourceRecords).get()?.n).toBe(50_000);
    expect(repo.get("seed-00000")).toBeUndefined();
    expect(repo.put(mail("independent", "c2"))).toBeDefined();
    expect(repo.query({ limit: 200 }).records).toHaveLength(200);
  });

  it("matches exact Unicode text with consistent ASCII case folding and literal wildcards", () => {
    repo.put({ ...mail("unicode"), subject: "Été UPDATES %_" });
    expect(repo.query({ search: "Été updates" }).records).toHaveLength(1);
    expect(repo.query({ search: "%_" }).records).toHaveLength(1);
    expect(repo.query({ search: "%' OR 1=1" }).records).toHaveLength(0);
  });

  it("has no time expiry and disconnect deletes only that connection", () => {
    repo.put(mail("old"));
    repo.put(mail("other", "c2"));
    repo.deleteConnection("c1");
    expect(repo.query().records.map((r) => r.connectionId)).toEqual(["c2"]);
  });
});
