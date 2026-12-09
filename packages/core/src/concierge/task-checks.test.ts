import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { createTestDb, type TestDb } from "../test/db.js";
import type { Routine } from "../routines/types.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { TaskChecks, waitingLine } from "./task-checks.js";

const NOW = Date.UTC(2026, 10, 12, 9);
const HOUR = 3_600_000;

describe("TaskChecks", () => {
  let testDb: TestDb;
  let routines: RoutinesRepository;
  let checks: TaskChecks;
  let listeners: Array<(routineId: string) => void>;
  let deactivated: string[];

  let gate: ((routine: Routine) => Promise<boolean>) | null = null;

  beforeEach(() => {
    gate = null;
    testDb = createTestDb();
    routines = new RoutinesRepository(testDb.db);
    listeners = [];
    deactivated = [];
    checks = new TaskChecks({
      routines,
      routineEngine: {
        deactivate: async (id) => void deactivated.push(id),
        onChange: (listener) => {
          listeners.push(listener);
          return () => {};
        },
        setFireGate: (next) => {
          gate = next;
        },
      },
      now: () => NOW,
    });
  });
  afterEach(() => testDb.close());

  /** A `defer` wake-up of chat `chatId`, timed at `at`, as runDefer stores it. */
  const timed = (chatId: string, at: number, extra: Record<string, unknown> = {}) =>
    routines.create({
      name: `check ${chatId}`,
      trigger: {
        type: "schedule",
        tzid: "UTC",
        tzMode: "fixed",
        localTime: "09:00",
        date: "2026-11-12",
      },
      actionName: "system:resume_session",
      args: { channel: "webchat", threadId: chatId, sessionId: "s", ...extra },
      nextRunAt: new Date(at),
    });
  /** An event wait of chat `chatId`, with its deadline and label. */
  const waiting = (chatId: string, deadline: number, extra: Record<string, unknown> = {}) =>
    routines.create({
      name: `wait ${chatId}`,
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      actionName: "system:resume_session",
      args: {
        channel: "webchat",
        threadId: chatId,
        sessionId: "s",
        waitingFor: "the CI run",
        deadline: new Date(deadline).toISOString(),
        ...extra,
      },
    });

  it("reads a task's soonest pending check, from its time or its deadline", async () => {
    await timed("chat-1", NOW + 2 * HOUR, { chatId: "task-1" });
    await waiting("chat-1", NOW + HOUR, { chatId: "task-1" });
    await timed("chat-1", NOW - HOUR, { chatId: "task-2" }); // fired already
    const other = await timed("chat-1", NOW + HOUR, { chatId: "task-3" });
    await routines.update(other, { enabled: false });
    expect(await checks.laterOf(["task-1", "task-2", "task-3"])).toEqual(
      new Map([["task-1", NOW + HOUR]]),
    );
  });

  it("reads when each task's pending one-off checks were set", async () => {
    await timed("chat-1", NOW + 2 * HOUR, { chatId: "task-1" });
    await waiting("task-1", NOW + HOUR);
    await timed("chat-1", NOW - HOUR, { chatId: "task-2" }); // fired already
    const made = await checks.madeAtOf(["task-1", "task-2"]);
    expect(made.get("task-1")).toEqual([expect.any(Number), expect.any(Number)]);
    expect(made.has("task-2")).toBe(false);
  });

  it("lists a chat's pending checks, the soonest first, with what an event wait waits for", async () => {
    const later = await timed("chat-1", NOW + 2 * HOUR);
    const soon = await waiting("chat-1", NOW + HOUR, { chatId: "task-1" });
    await timed("chat-2", NOW + HOUR);
    expect(await checks.inChat("chat-1")).toEqual([
      {
        id: soon,
        name: "wait chat-1",
        at: NOW + HOUR,
        waitingFor: "the CI run",
        taskId: "task-1",
        createdAt: expect.any(Number),
      },
      {
        id: later,
        name: "check chat-1",
        at: NOW + 2 * HOUR,
        waitingFor: null,
        taskId: null,
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("cancels a check only from its own chat", async () => {
    const id = await timed("chat-1", NOW + HOUR);
    expect(await checks.cancel("chat-2", id)).toBe(false);
    expect(await routines.findById(id)).not.toBeNull();
    expect(await checks.cancel("chat-1", id)).toBe(true);
    expect(await routines.findById(id)).toBeNull();
    expect(deactivated).toEqual([id]);
  });

  it("cancels every check of a task its owner's chats scheduled, and no other", async () => {
    await timed("chat-1", NOW + HOUR, { chatId: "task-1" });
    await waiting("chat-1", NOW + HOUR, { chatId: "task-1" });
    const kept = await timed("chat-1", NOW + HOUR, { chatId: "task-2" });
    const others = await timed("ann-chat", NOW + HOUR, {
      taskId: "task-1",
      ownerKey: "visitor:acct-ann",
    });
    expect(await checks.cancelFor("task-1", "guardian")).toBe(2);
    expect((await routines.findAll()).map((routine) => routine.id).sort()).toEqual(
      [kept, others].sort(),
    );
  });

  it("cancels a stopped task's check whose time passed while Rome was down, which would fire", async () => {
    const overdue = await timed("chat-a", NOW - 60_000, { chatId: "t1" });
    expect(await checks.pendingTaskIds()).toEqual(["t1"]);
    expect(await checks.cancelFor("t1", "guardian")).toBe(1);
    expect(deactivated).toEqual([overdue]);
    // It no longer shows as pending in its chat, as before.
    expect(await checks.inChat("chat-a")).toEqual([]);
  });

  it("turns down a fire of a check whose task is stopped, and cancels it", async () => {
    const ended = new Set(["stopped-task"]);
    checks.guardFires(async (taskId) => ended.has(taskId));
    const routine = async (id: string) => (await routines.findById(id)) as unknown as Routine;
    const stopped = await timed("chat-a", NOW + 60_000, { chatId: "stopped-task" });
    const open = await timed("chat-b", NOW + 60_000, { chatId: "open-task" });
    const plain = await timed("chat-c", NOW + 60_000);
    expect(await gate!(await routine(stopped))).toBe(false);
    expect(deactivated).toEqual([stopped]);
    expect(await gate!(await routine(open))).toBe(true);
    expect(await gate!(await routine(plain))).toBe(true);
  });

  it("reads a task chat's own wake-up as its task's check, to be later, cancelled and turned down", async () => {
    // A task chat's `defer` names no task: its chat is the task.
    const own = await timed("task-1", NOW + HOUR);
    const stopped = await timed("task-2", NOW + HOUR);
    expect(await checks.laterOf(["task-1"])).toEqual(new Map([["task-1", NOW + HOUR]]));
    // The chat's checks still say no task was named.
    expect((await checks.inChat("task-1"))[0]).toMatchObject({ id: own, taskId: null });
    // The digest's "checked three times" counts only the Concierge's checks.
    expect(await checks.timesScheduled(["task-1"])).toEqual(new Map());
    expect(await checks.cancelFor("task-1", "guardian")).toBe(1);
    expect(deactivated).toEqual([own]);
    checks.guardFires(async (taskId) => taskId === "task-2");
    expect(await gate!((await routines.findById(stopped)) as unknown as Routine)).toBe(false);
    expect(deactivated).toEqual([own, stopped]);
  });

  it("counts an event wait from before deadlines as pending, with no time", async () => {
    const old = await routines.create({
      name: "old wait",
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      actionName: "system:resume_session",
      args: { channel: "webchat", threadId: "chat-1", sessionId: "s", chatId: "task-1" },
    });
    expect(await checks.laterOf(["task-1"])).toEqual(new Map([["task-1", Infinity]]));
    expect(await checks.inChatForApi("chat-1")).toEqual([
      {
        id: old,
        name: "old wait",
        at: null,
        waitingFor: null,
        taskId: "task-1",
        createdAt: expect.any(Number),
      },
    ]);
  });

  it("tells each task whose soonest check came, moved or went", async () => {
    const changed: string[] = [];
    checks.watch((taskId) => changed.push(taskId));
    const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    const id = await timed("chat-1", NOW + HOUR, { chatId: "task-1" });
    for (const listener of listeners) listener(id);
    await flush();
    expect(changed).toEqual(["task-1"]);
    // A change that moves no task's check tells nothing.
    await timed("chat-1", NOW + 3 * HOUR, { chatId: "task-1" });
    for (const listener of listeners) listener(id);
    await flush();
    expect(changed).toEqual(["task-1"]);
    await checks.cancelFor("task-1", "guardian");
    for (const listener of listeners) listener(id);
    await flush();
    expect(changed).toEqual(["task-1", "task-1"]);
  });
});

describe("waitingLine", () => {
  const check = { id: "r", name: "GitHub CI run", taskId: null, createdAt: 0 };

  it("says what a check waits for and when it looks again, in minutes from now", () => {
    expect(
      waitingLine({ ...check, at: NOW + 20 * 60_000, waitingFor: "github.workflow_run" }, NOW),
    ).toBe(
      `waiting: "GitHub CI run" for event github.workflow_run, checks again by ${new Date(NOW + 20 * 60_000).toISOString()} (in about 20 min)`,
    );
    expect(waitingLine({ ...check, at: NOW + 90 * 60_000, waitingFor: null }, NOW)).toBe(
      `waiting: "GitHub CI run", checks again at ${new Date(NOW + 90 * 60_000).toISOString()} (in about 90 min)`,
    );
  });

  it("names no time for an event wait with no deadline", () => {
    expect(
      waitingLine(
        { ...check, at: Number.POSITIVE_INFINITY, waitingFor: "github.pull_request" },
        NOW,
      ),
    ).toBe('waiting: "GitHub CI run" for event github.pull_request, no deadline');
  });
});
