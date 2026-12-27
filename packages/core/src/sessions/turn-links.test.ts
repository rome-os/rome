import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { ChatId } from "@rome-os/app-runtime";
import { sql } from "drizzle-orm";
import { ChatRepository } from "../chats/storage/chat-repository.js";
import { MessageRepository } from "../chats/storage/message-repository.js";
import type { InboundMessage } from "../chats/storage/message.js";
import { type ChatRef, placeIn } from "../chats/storage/place.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { platformPrompt } from "../core/turn-opening.js";
import { TurnLinks } from "./turn-links.js";

const ALICE = { platform: "telegram", id: "alice" };
const ROME = { platform: "telegram", id: "rome_bot" };
const SPEAKER_STARTED = new Date("2026-10-29T01:00:00Z");

describe("TurnLinks", () => {
  let testDb: TestDb;
  let messages: MessageRepository;
  let links: TurnLinks;
  let chat: ChatRef;

  function heard(key: string, secondsAfterSpeaker: number, extra: Partial<InboundMessage> = {}) {
    const recorded = messages.record({
      direction: "toRome",
      key,
      place: placeIn(chat),
      saidBy: { account: ALICE, name: "Alice" },
      body: { text: key },
      at: new Date(SPEAKER_STARTED.getTime() + secondsAfterSpeaker * 1000),
      ...extra,
    });
    if (!recorded) throw new Error(`${key} was not recorded`);
    return recorded.id;
  }

  function speaker(id: string, threadId: string | null = null, started = SPEAKER_STARTED) {
    testDb.db.run(sql`
      INSERT INTO rome_sessions (id, name, type, chat_id, chat_platform, thread_id, account_id, created_at, activity_at)
      VALUES (${id}, 'Speaker', 'channel', ${chat.id}, 'telegram', ${threadId}, 'rome_bot',
        ${started.getTime() / 1000}, ${started.getTime() / 1000})
    `);
  }

  beforeEach(() => {
    testDb = createTestDb();
    chat = new ChatRepository(testDb.db).start(
      { platform: "telegram", externalId: "-100" as ChatId },
      "group",
      null,
    ).ref;
    messages = new MessageRepository(testDb.db);
    links = new TurnLinks(testDb.db, messages);
    speaker("speaker-1");
  });
  afterEach(() => testDb.close());

  it("retains the queued platform route across a pick and restart", async () => {
    const ask = heard("m1", 5);
    const prompt = platformPrompt(
      { romeSessionId: "speaker-1", promptPersisted: true },
      "m1",
      ask,
      links,
      undefined,
    )!;
    await prompt.onPlatformInput("turn-1", "queued", "google/gemini-3.8-flash");
    await prompt.link("turn-1");
    expect(links.linkOf("speaker-1", ask)?.inputState).toBe("queued");
    links.forgetInputsInFlight();
    expect(links.linkOf("speaker-1", ask)?.inputState).toBe("cancelled");
    expect(links.cancelledKeys("speaker-1", ["m1"]).has("m1")).toBe(true);
    expect(links.unseen("speaker-1")).toEqual([]);
  });

  it("link a prompt queued, then to the turn that runs it, keeping its input state", () => {
    const ask = heard("m1", 5);

    links.prompt(ask, "speaker-1", null, "queued");
    expect(links.linkOf("speaker-1", ask)).toMatchObject({
      role: "prompt",
      turnId: null,
      inputState: "queued",
    });

    links.promptRuns("speaker-1", ask, "turn-1", "submitted");
    expect(links.linkOf("speaker-1", ask)).toMatchObject({
      turnId: "turn-1",
      inputState: "submitted",
    });

    const waiting = heard("m2", 6);
    links.prompt(waiting, "speaker-1", null, "queued", "google/gemini-3.8-flash");
    links.forgetInputsInFlight();
    expect(links.linkOf("speaker-1", waiting)?.inputState).toBe("cancelled");
    expect(links.linkOf("speaker-1", ask)?.inputState).toBe("unknown");
  });

  it("make a message caught up on the session's prompt when it later wakes a turn", () => {
    const line = heard("m1", 5);
    links.seen([line], "speaker-1", "turn-1");
    links.prompt(line, "speaker-1", "turn-2");

    expect(links.linkOf("speaker-1", line)).toMatchObject({ role: "prompt", turnId: "turn-2" });
  });

  it("queue a message caught up on as a prompt without the turn that caught up on it", () => {
    const line = heard("m1", 5);
    links.seen([line], "speaker-1", "turn-1");
    links.prompt(line, "speaker-1", null, "queued");

    expect(links.linkOf("speaker-1", line)).toMatchObject({
      role: "prompt",
      turnId: null,
      inputState: "queued",
    });
  });

  it("read two alike messages with their own keys as two messages", () => {
    const first = heard("m1", 5, { body: { text: "ok" } });
    const second = heard("m2", 5, { body: { text: "ok" } });

    expect(links.unseen("speaker-1").map((line) => line.id)).toEqual([first, second]);
    links.seen([first], "speaker-1", "turn-1");
    expect(links.unseen("speaker-1").map((line) => line.id)).toEqual([second]);
  });

  it("read one copy of a message two of Rome's accounts each hold, and none once one is seen", () => {
    const mine = heard("rome_bot:5", 5, { body: { text: "ok" } });
    const theirs = heard("other_bot:9", 5, { body: { text: "ok" } });

    expect(links.unseen("speaker-1").map((line) => line.id)).toEqual([mine]);
    links.seen([theirs], "speaker-1", "turn-1");
    expect(links.unseen("speaker-1")).toEqual([]);
    // The copy is linked as seen, so later catch-ups do not read it again.
    expect(links.linkOf("speaker-1", mine)).toMatchObject({ role: "seen", turnId: null });
  });

  it("read a second alike message as its own, once a copy of the first is seen", () => {
    const mine = heard("rome_bot:5", 5, { body: { text: "ok" } });
    const theirs = heard("other_bot:9", 5, { body: { text: "ok" } });
    const again = heard("rome_bot:6", 5, { body: { text: "ok" } });
    links.seen([theirs], "speaker-1", "turn-1");
    links.prompt(mine, "speaker-1", "turn-1");

    expect(links.unseen("speaker-1").map((line) => line.id)).toEqual([again]);
  });

  it("hold every copy of an undecided message out of catch-up, and read one once it is decided", () => {
    const mine = heard("rome_bot:5", 5, { body: { text: "ok" } });
    heard("other_bot:9", 5, { body: { text: "ok" } });
    links.wakeUndecided(mine);

    expect(links.unseen("speaker-1")).toEqual([]);
    links.wakeDecided(mine);
    expect(links.unseen("speaker-1").map((line) => line.id)).toEqual([mine]);
  });

  it("read one copy of a photo two accounts saved under their own names and places", () => {
    const photo = (key: string, fileName: string, path: string) =>
      heard(key, 5, {
        body: {
          text: "look",
          attachments: [{ type: "image", fileName, localPath: path, caption: "sunset" }],
        },
      });
    const mine = photo("rome_bot:5", "photo_5.jpg", "/media/rome_bot/5/photo_5.jpg");
    photo("other_bot:9", "photo_9.jpg", "/media/other_bot/9/photo_9.jpg");

    expect(links.unseen("speaker-1").map((line) => line.id)).toEqual([mine]);
    links.seen([mine], "speaker-1", "turn-1");
    expect(links.unseen("speaker-1")).toEqual([]);
  });

  it("read alike messages whose keys only look per-account as their own outside a basic group", () => {
    chat = new ChatRepository(testDb.db).start(
      { platform: "telegram", externalId: "-1001234567890123" as ChatId },
      "group",
      null,
    ).ref;
    testDb.db.run(sql`
      INSERT INTO rome_sessions (id, name, type, chat_id, chat_platform, account_id, created_at, activity_at)
      VALUES ('speaker-2', 'Speaker', 'channel', ${chat.id}, 'telegram', 'rome_bot',
        ${SPEAKER_STARTED.getTime() / 1000}, ${SPEAKER_STARTED.getTime() / 1000})
    `);
    const first = heard("rome:a", 5, { body: { text: "ok" } });
    const second = heard("other:b", 5, { body: { text: "ok" } });
    links.seen([first], "speaker-2", "turn-1");

    expect(links.unseen("speaker-2").map((line) => line.id)).toEqual([second]);
  });

  it("answer each message's prompt or answer turn, leaving out messages only caught up on", () => {
    const ask = heard("m1", 5);
    const reply = heard("m2", 6, { saidBy: { account: ROME, agent: "main" } });
    const aside = heard("m3", 7);
    links.prompt(ask, "speaker-1", "turn-1");
    links.answer(reply, "speaker-1", "turn-1");
    links.seen([aside], "speaker-1", "turn-1");

    const turns = links.turnsOf([ask, reply, aside]);
    expect([...turns.keys()].sort()).toEqual([ask, reply].sort());
    expect(turns.get(reply)).toMatchObject({ role: "answer", turnId: "turn-1" });
  });

  it("answer a message two sessions took as a prompt with the turn of the one that started first", () => {
    speaker("speaker-0", null, new Date(SPEAKER_STARTED.getTime() - 60_000));
    const ask = heard("m1", 5);
    links.prompt(ask, "speaker-1", "turn-1");
    links.prompt(ask, "speaker-0", "turn-0");

    expect(links.turnsOf([ask]).get(ask)).toMatchObject({ turnId: "turn-0" });
  });

  it("catch a speaker up on what it has not seen since it started, oldest first", () => {
    heard("before", -60);
    heard("same-second", 0);
    const ask = heard("m1", 5);
    const aside = heard("m2", 6);
    const later = heard("m3", 7, { replyTo: "m2" });
    links.prompt(ask, "speaker-1", "turn-1");

    const unseen = links.unseen("speaker-1");
    expect(unseen.map((line) => line.id)).toEqual([aside, later]);
    expect(unseen[1]?.quoted).toMatchObject({ id: aside, text: "m2" });

    links.seen([aside, later], "speaker-1", "turn-2");
    expect(links.unseen("speaker-1")).toEqual([]);
  });

  it("tell a thread's starter, quoted from the open chat, from a quote inside the thread", () => {
    speaker("speaker-t", "topic-1");
    const starter = heard("start", 2);
    const inThread = (key: string, seconds: number, extra: Partial<InboundMessage> = {}) =>
      heard(key, seconds, { place: placeIn(chat, "topic-1" as ChatId), ...extra });
    inThread("first", 3, { replyTo: "start", saidBy: { account: ROME, agent: "main" } });
    inThread("question", 4);
    inThread("answer", 5, { replyTo: "question", saidBy: { account: ROME, agent: "main" } });

    const unseen = links.unseen("speaker-t");
    expect(unseen.map((line) => [line.text, line.quotesOutside])).toEqual([
      ["first", true],
      ["question", false],
      ["answer", false],
    ]);
    expect(unseen[0]?.quoted?.id).toBe(starter);
    // In the open chat, no quote is from outside it.
    expect(links.unseen("speaker-1").every((line) => !line.quotesOutside)).toBe(true);
  });

  it("read a message of Rome's that kept no name as Rome's", () => {
    heard("m1", 5, { saidBy: { account: ROME, agent: "main" } });

    expect(links.unseen("speaker-1")[0]).toMatchObject({ senderName: "Rome", fromRome: true });
  });

  it("hold a message out of catch-up while its wake is undecided", () => {
    const line = heard("m1", 5);
    links.wakeUndecided(line);
    expect(links.unseen("speaker-1")).toEqual([]);

    links.wakeDecided(line);
    expect(links.unseen("speaker-1").map((unseen) => unseen.id)).toEqual([line]);
  });

  it("catch up nothing for a session in no chat, and link no message Chats does not hold", () => {
    testDb.db.run(sql`
      INSERT INTO rome_sessions (id, name, type, created_at, activity_at)
      VALUES ('run-1', 'Run', 'subagent', 0, 0)
    `);
    expect(links.unseen("run-1")).toEqual([]);

    links.seen([9999], "speaker-1", "turn-1");
    expect(links.linkOf("speaker-1", 9999)).toBeNull();
  });
});
