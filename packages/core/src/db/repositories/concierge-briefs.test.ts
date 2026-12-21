import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../../test/db.js";
import { ConciergeBriefsRepository } from "./concierge-briefs.js";

const closes: (() => void)[] = [];
const setup = () => {
  const db = createTestDb();
  closes.push(db.close);
  return new ConciergeBriefsRepository(db.db);
};
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
const at = new Date("2026-12-15T17:00:00Z");
const input = {
  runKey: "guardian:2026-12-15:morning",
  owner: "guardian",
  slot: "morning" as const,
  localDate: "2026-12-15",
};
const draft = [{ id: "mail:123", fingerprint: "v1", text: "Alex needs an answer" }];

describe("brief publication journal", () => {
  it("grants only one concurrent lease for a scheduled slot", async () => {
    const repo = setup();
    const leases = await Promise.all([repo.reserve(input, at), repo.reserve(input, at)]);
    expect(leases.filter(Boolean)).toHaveLength(1);
  });
  it("never turns a queued draft into a fact the guardian was told", async () => {
    const repo = setup();
    const lease = await repo.reserve(input, at);
    expect(lease).not.toBeNull();
    await repo.stage(lease!, draft, "main", "brief-message", at);
    expect(await repo.told("guardian", new Date(0))).toEqual(new Set());
    expect(await repo.published(lease!, "brief", at)).toBe(true);
    expect(await repo.told("guardian", new Date(0))).toEqual(new Set(['["mail:123","v1"]']));
    expect(await repo.told("visitor", new Date(0))).toEqual(new Set());
  });
  it("dates the latest settled morning by its start, and skips failed runs", async () => {
    const repo = setup();
    expect(await repo.lastSettledStart("guardian", "morning")).toBeNull();
    const first = await repo.reserve(input, at);
    await repo.stage(first!, [], "main", "", at);
    const later = new Date(at.getTime() + 86400000);
    const failed = await repo.reserve({ ...input, runKey: "next", localDate: "2026-12-16" }, later);
    await repo.failed(failed!, later);
    expect(await repo.lastSettledStart("guardian", "morning")).toEqual(at);
    expect(await repo.lastSettledStart("guardian", "evening")).toBeNull();
  });
  it("settles an empty slot with no told entries and cannot rerun it", async () => {
    const repo = setup();
    const lease = await repo.reserve(input, at);
    await repo.stage(lease!, [], "main", "unused", at);
    expect(await repo.published(lease!, "brief", at)).toBe(false);
    expect(await repo.reserve(input, new Date(at.getTime() + 60 * 60_000))).toBeNull();
    expect(await repo.told("guardian", new Date(0))).toEqual(new Set());
  });
  it("keeps a failed draft for retry and refuses the old worker's token", async () => {
    const repo = setup();
    const old = await repo.reserve(input, at);
    await repo.stage(old!, draft, "main", "same-message-id", at);
    await repo.failed(old!, at);
    const retry = await repo.reserve(input, at);
    expect(retry?.draft).toEqual(draft);
    expect(retry?.messageId).toBe("same-message-id");
    expect(retry?.leaseToken).not.toBe(old?.leaseToken);
    expect(await repo.published(old!, "brief", at)).toBe(false);
    expect(await repo.published(retry!, "brief", at)).toBe(false);
  });
  it("can restage and confirm a failed draft without changing its message identity", async () => {
    const repo = setup();
    const old = await repo.reserve(input, at);
    await repo.stage(old!, draft, "main", "same-message-id", at);
    await repo.failed(old!, at);
    const retry = await repo.reserve(input, at);
    expect(await repo.stage(retry!, retry!.draft!, retry!.chatId!, retry!.messageId!, at)).toBe(
      true,
    );
    expect(await repo.published(retry!, "brief", at)).toBe(true);
    expect(await repo.reserve(input, new Date(at.getTime() + 60 * 60_000))).toBeNull();
  });
  it("looks up only requested owner topics, pruning inactive history but retaining drafts and active facts", async () => {
    const repo = setup();
    const first = await repo.reserve(input, at);
    await repo.stage(first!, draft, "main", "sent", at);
    await repo.published(first!, "brief", at);
    const pending = await repo.reserve({ ...input, runKey: "pending" }, at);
    await repo.stage(pending!, draft, "main", "uncertain", at);
    expect(await repo.toldFor("guardian", ["mail:123"])).toEqual(new Set(['["mail:123","v1"]']));
    expect(await repo.toldFor("guardian", ["elsewhere"])).toEqual(new Set());
    expect(await repo.toldFor("visitor", ["mail:123"])).toEqual(new Set());
    await repo.prune("guardian", new Date(at.getTime() + 31 * 86400000), ["mail:123"]);
    expect(await repo.toldFor("guardian", ["mail:123"])).toHaveProperty("size", 1);
    expect(await repo.settled(input.runKey, "guardian")).toBe(false);
    expect((await repo.pending("guardian")).map((row) => row.id)).toEqual([pending!.id]);
    await repo.prune("guardian", new Date(at.getTime() + 31 * 86400000), []);
    expect(await repo.toldFor("guardian", ["mail:123"])).toHaveProperty("size", 0);
  });
});

it("expires settled traces without a source pool while retaining active non-mail ledger entries and pending drafts", async () => {
  const repo = setup();
  const lease = await repo.reserve(input, at);
  await repo.stage(
    lease!,
    [{ id: "task:active", fingerprint: "v1", text: "Still waiting" }],
    "main",
    "sent",
    at,
  );
  await repo.published(lease!, "brief", at);
  const pending = await repo.reserve({ ...input, runKey: "pending-safe" }, at);
  await repo.stage(pending!, draft, "main", "uncertain", at);
  await repo.maintenance("guardian", new Date(at.getTime() + 31 * 86400000));
  expect(await repo.settled(input.runKey, "guardian")).toBe(false);
  expect(await repo.toldFor("guardian", ["task:active"])).toHaveProperty("size", 1);
  expect((await repo.pending("guardian")).map((row) => row.id)).toEqual([pending!.id]);
});
