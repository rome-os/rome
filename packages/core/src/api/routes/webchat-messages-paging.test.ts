import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { createWebchatRuntime } from "./webchat.js";
import { buildTestDeps, createTestDb, type TestDb, type TestDeps } from "../../test/helpers.js";
import { seedBaseline } from "../../test/seeds.js";

interface WireMessage {
  id: string;
  turnId: string | null;
  role: string;
  traceSummary?: unknown;
}

interface WirePage {
  messages: WireMessage[];
  nextCursor: string | null;
  layout?: unknown;
}

const SESSION_ID = "paging-session";
// Recent, so the session's traces are not archived by the idle-session cutoff.
const BASE_SECONDS = Math.floor(Date.now() / 1000) - 3600;

describe("GET /chat/sessions/:id/messages paging", () => {
  let testDb: TestDb;
  let deps: TestDeps;

  /** Moves row `id` to `seconds`, the session's own row or its chat line
   *  alike. A session sees what was said in its chat since it was made, so
   *  it moves back with them. */
  function setCreatedAt(id: string, seconds: number) {
    testDb.db.run(sql`UPDATE rome_agent_messages SET created_at = ${seconds} WHERE id = ${id}`);
    testDb.db.run(sql`UPDATE chat_messages SET said_at = ${seconds} WHERE key = ${id}`);
    testDb.db.run(sql`UPDATE rome_sessions SET created_at = min(created_at, ${seconds})
      WHERE id = ${SESSION_ID}`);
  }

  /** One turn: user, trace (with blocks), assistant, all inside `startSeconds`..+2. */
  async function seedTurn(index: number, startSeconds: number) {
    const turnId = `turn-${index}`;
    await deps.webchatRepo.addMessage(
      `u-${index}`,
      SESSION_ID,
      "user",
      `question ${index}`,
      turnId,
    );
    await deps.webchatRepo.appendTraceBlocks({
      messageId: `t-${index}`,
      sessionId: SESSION_ID,
      turnId,
      startSeq: 0,
      blocks: [
        { type: "tool_use", id: `tool-${index}`, tool: "Read", input: {} },
        { type: "tool_result", toolUseId: `tool-${index}`, tool: "Read", output: "x" },
        { type: "turn_end", turnId, status: "completed", durationMs: 1000 + index },
      ],
    });
    await deps.webchatRepo.addMessage(
      `a-${index}`,
      SESSION_ID,
      "assistant",
      JSON.stringify([{ type: "text", content: `answer ${index}` }]),
      turnId,
    );
    await setCreatedAt(`u-${index}`, startSeconds);
    await setCreatedAt(`t-${index}`, startSeconds + 1);
    await setCreatedAt(`a-${index}`, startSeconds + 2);
  }

  async function getPage(query: string): Promise<WirePage> {
    const app = createWebchatRuntime(deps).routes;
    const res = await app.request(`/chat/sessions/${SESSION_ID}/messages${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as WirePage;
  }

  beforeEach(async () => {
    testDb = createTestDb();
    deps = await buildTestDeps(testDb.db);
    await seedBaseline(testDb.db);
    await deps.webchatRepo.createSession(SESSION_ID, "Paging");
  });

  afterEach(() => {
    rs.restoreAllMocks();
    testDb.close();
  });

  it("returns the whole session as a bare array when no paging parameter is given", async () => {
    for (let i = 0; i < 4; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);
    const app = createWebchatRuntime(deps).routes;

    const res = await app.request(`/chat/sessions/${SESSION_ID}/messages`);

    const body = (await res.json()) as WireMessage[];
    expect(Array.isArray(body)).toBe(true);
    expect(body.map((m) => m.id)).toEqual([
      "u-0",
      "t-0",
      "a-0",
      "u-1",
      "t-1",
      "a-1",
      "u-2",
      "t-2",
      "a-2",
      "u-3",
      "t-3",
      "a-3",
    ]);
  });

  it("returns the newest messages with the traces of their turns and a cursor for the older ones", async () => {
    for (let i = 0; i < 5; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);

    const page = await getPage("?limit=4");

    expect(page.messages.map((m) => m.id)).toEqual(["u-3", "t-3", "a-3", "u-4", "t-4", "a-4"]);
    expect(page.nextCursor).toEqual(expect.any(String));
  });

  it("reads who sent only the page's own user messages", async () => {
    for (let i = 0; i < 5; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);
    const actors = rs.spyOn(deps.webchatRepo, "getUserMessageActors");
    const sources = rs.spyOn(deps.webchatRepo, "getUserMessageSources");

    await getPage("?limit=4");

    expect(actors).toHaveBeenCalledWith(SESSION_ID, ["u-3", "u-4"]);
    expect(sources).toHaveBeenCalledWith(SESSION_ID, ["u-3", "u-4"]);
  });

  it("carries the saved layout on the first page only", async () => {
    for (let i = 0; i < 3; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);
    const layout = [{ id: "w1", type: "projects", order: 1 }];
    await deps.webchatRepo.saveLayout(SESSION_ID, layout);

    const first = await getPage("?limit=1");
    expect(first.layout).toEqual(layout);
    expect(first.nextCursor).toEqual(expect.any(String));

    const older = await getPage(`?limit=1&before=${encodeURIComponent(first.nextCursor ?? "")}`);
    expect(older.messages.length).toBeGreaterThan(0);
    expect("layout" in older).toBe(false);
  });

  it("reports a null layout on the first page when none was saved", async () => {
    await seedTurn(0, BASE_SECONDS);

    const page = await getPage("?limit=5");

    expect(page.layout).toBeNull();
  });

  it("walks back through every message exactly once and ends with a null cursor", async () => {
    for (let i = 0; i < 7; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);
    const full = (await (
      await createWebchatRuntime(deps).routes.request(`/chat/sessions/${SESSION_ID}/messages`)
    ).json()) as WireMessage[];

    const pages: WireMessage[][] = [];
    let cursor: string | null = null;
    do {
      const page: WirePage = await getPage(
        `?limit=6${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`,
      );
      pages.unshift(page.messages);
      cursor = page.nextCursor;
    } while (cursor);

    expect(pages.map((page) => new Set(page.map((m) => m.turnId)).size)).toEqual([1, 3, 3]);
    expect(pages.flat().map((m) => m.id)).toEqual(full.map((m) => m.id));
  });

  it("gives a reply that lands after the next turn started the place it was said", async () => {
    await seedTurn(0, BASE_SECONDS);
    await seedTurn(1, BASE_SECONDS + 10);
    // The earlier turn's reply lands after the later turn's.
    await setCreatedAt("a-0", BASE_SECONDS + 15);

    const page = await getPage("?limit=2");

    // Both replies, and the traces of both turns, which are older than both: they
    // stand right after the oldest message, so the page starts with a message.
    expect(page.messages.map((m) => m.id)).toEqual(["a-1", "t-0", "t-1", "a-0"]);
    const older = await getPage(`?limit=2&before=${encodeURIComponent(page.nextCursor ?? "")}`);
    expect(older.messages.map((m) => m.id)).toEqual(["u-0", "t-0", "u-1", "t-1"]);
    expect(older.nextCursor).toBeNull();
  });

  it("brings a turn's trace with every page that holds one of its messages, and counts it toward no limit", async () => {
    await seedTurn(0, BASE_SECONDS);

    const newest = await getPage("?limit=1");
    expect(newest.messages.map((m) => m.id)).toEqual(["a-0", "t-0"]);
    const older = await getPage(`?limit=1&before=${encodeURIComponent(newest.nextCursor ?? "")}`);
    expect(older.messages.map((m) => m.id)).toEqual(["u-0", "t-0"]);
    expect(older.nextCursor).toBeNull();
  });

  it("counts a row without a turn as a message of its own", async () => {
    await seedTurn(0, BASE_SECONDS);
    await deps.webchatRepo.addMessage("note-1", SESSION_ID, "assistant", "[]");
    await deps.webchatRepo.addMessage("note-2", SESSION_ID, "assistant", "[]");
    await setCreatedAt("note-1", BASE_SECONDS + 20);
    await setCreatedAt("note-2", BASE_SECONDS + 30);
    await seedTurn(1, BASE_SECONDS + 40);

    const first = await getPage("?limit=3");
    expect(first.messages.map((m) => m.id)).toEqual(["note-2", "u-1", "t-1", "a-1"]);

    const second = await getPage(`?limit=3&before=${encodeURIComponent(first.nextCursor ?? "")}`);
    expect(second.messages.map((m) => m.id)).toEqual(["u-0", "t-0", "a-0", "note-1"]);
    expect(second.nextCursor).toBeNull();
  });

  it("splits turns that start in the same second without repeating or dropping any", async () => {
    for (let i = 0; i < 6; i += 1) await seedTurn(i, BASE_SECONDS);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: WirePage = await getPage(
        `?limit=2${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`,
      );
      seen.push(...page.messages.filter((m) => m.role === "user").map((m) => m.id));
      cursor = page.nextCursor;
    } while (cursor);

    expect([...seen].sort()).toEqual(["u-0", "u-1", "u-2", "u-3", "u-4", "u-5"]);
  });

  it("builds the same trace summary for a row as the full list does", async () => {
    for (let i = 0; i < 3; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);
    const full = (await (
      await createWebchatRuntime(deps).routes.request(`/chat/sessions/${SESSION_ID}/messages`)
    ).json()) as WireMessage[];

    const page = await getPage("?limit=1");

    const fullSummary = full.find((m) => m.id === "t-2")?.traceSummary;
    expect(fullSummary).toBeDefined();
    expect(page.messages.find((m) => m.id === "t-2")?.traceSummary).toEqual(fullSummary);
  });

  it("keeps an ended turn's summary on first read and serves it from then on", async () => {
    await seedTurn(0, BASE_SECONDS);
    const storedSummary = () =>
      testDb.db.get<{ trace_summary: string | null }>(
        sql`SELECT trace_summary FROM rome_agent_messages WHERE id = 't-0'`,
      )?.trace_summary ?? null;
    expect(storedSummary()).toBeNull();

    // The first read of an old turn makes its summary and keeps it.
    const first = (await getPage("?limit=10")).messages.find((m) => m.id === "t-0");
    expect(first?.traceSummary).toMatchObject({ totalSteps: 1, turnStatus: "completed" });
    expect(JSON.parse(storedSummary() ?? "null")).toEqual({
      version: 1,
      summary: first?.traceSummary,
    });

    // Later reads take the stored summary and parse no blocks: a changed
    // stored value is what comes back.
    testDb.db.run(sql`UPDATE rome_agent_messages
      SET trace_summary = json_set(trace_summary, '$.summary.totalSteps', 99) WHERE id = 't-0'`);
    const second = (await getPage("?limit=10")).messages.find((m) => m.id === "t-0");
    expect(second?.traceSummary).toMatchObject({ totalSteps: 99 });

    // One stored by another version is made again from the blocks, and stored.
    testDb.db.run(sql`UPDATE rome_agent_messages
      SET trace_summary = json_set(trace_summary, '$.version', 0) WHERE id = 't-0'`);
    const rebuilt = (await getPage("?limit=10")).messages.find((m) => m.id === "t-0");
    expect(rebuilt?.traceSummary).toMatchObject({ totalSteps: 1 });
    expect(JSON.parse(storedSummary() ?? "null")).toMatchObject({ version: 1 });

    // A block written to the trace afterwards counts on the next read.
    await deps.webchatRepo.appendTraceBlocks({
      messageId: "t-0",
      sessionId: SESSION_ID,
      turnId: "turn-0",
      startSeq: 3,
      blocks: [{ type: "tool_use", id: "tool-late", tool: "Read", input: {} }],
    });
    const third = (await getPage("?limit=10")).messages.find((m) => m.id === "t-0");
    expect(third?.traceSummary).toMatchObject({ totalSteps: 2 });
  });

  it("keeps no summary for a turn that is still running", async () => {
    await deps.webchatRepo.addMessage("u-run", SESSION_ID, "user", "still going", "turn-run");
    await deps.webchatRepo.appendTraceBlocks({
      messageId: "t-run",
      sessionId: SESSION_ID,
      turnId: "turn-run",
      startSeq: 0,
      blocks: [{ type: "tool_use", id: "tool-run", tool: "Read", input: {} }],
    });

    const page = await getPage("?limit=10");

    expect(page.messages.find((m) => m.id === "t-run")?.traceSummary).toMatchObject({
      totalSteps: 1,
    });
    expect(
      testDb.db.get<{ trace_summary: string | null }>(
        sql`SELECT trace_summary FROM rome_agent_messages WHERE id = 't-run'`,
      )?.trace_summary,
    ).toBeNull();
  });

  it("reads trace blocks only for the turns in the page", async () => {
    for (let i = 0; i < 6; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);
    const traceReads = rs.spyOn(deps.webchatRepo, "getTraceContents");

    await getPage("?limit=4");

    expect(traceReads).toHaveBeenCalledTimes(1);
    expect(traceReads.mock.calls[0]?.[1]?.messageIds).toEqual(["t-4", "t-5"]);
  });

  it("limits a trace read to the named messages", async () => {
    for (let i = 0; i < 3; i += 1) await seedTurn(i, BASE_SECONDS + i * 10);

    const contents = await deps.webchatRepo.getTraceContents(SESSION_ID, { messageIds: ["t-1"] });

    expect(contents.map((row) => row.id)).toEqual(["t-1"]);
    expect(JSON.parse(contents[0]?.content ?? "[]")).toHaveLength(3);
    expect(await deps.webchatRepo.getTraceContents(SESSION_ID, { messageIds: [] })).toEqual([]);
  });

  it.each([
    "?limit=0",
    "?limit=abc",
    "?limit=1000",
    "?limit=2&before=not-a-cursor",
  ])("rejects %s", async (query) => {
    const app = createWebchatRuntime(deps).routes;

    const res = await app.request(`/chat/sessions/${SESSION_ID}/messages${query}`);

    expect(res.status).toBe(400);
  });

  it("answers 404 for an unknown session", async () => {
    const app = createWebchatRuntime(deps).routes;

    const res = await app.request("/chat/sessions/missing/messages?limit=2");

    expect(res.status).toBe(404);
  });
});
