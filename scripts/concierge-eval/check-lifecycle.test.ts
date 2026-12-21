import { describe, it, expect } from "@rstest/core";
import {
  UnexpectedTask,
  assertCheckBatch,
  clearChecks,
  unexpectedCard,
  waitForWake,
} from "./check-lifecycle.js";
import type { PendingCheck } from "./api.js";

describe("check lifecycle", () => {
  it("halts on unsettled runs even when the first poll saw no pending check", async () => {
    const clear = (status?: string, enabled = true) =>
      clearChecks(
        {
          tasks: async () => [],
          turns: async () => [],
          checks: async () => [],
          cancelCheck: async () => {},
          stopTask: async () => {},
          chatRoutines: async () => [
            {
              id: "fired",
              enabled,
              lastFiredAt: null,
              actionName: "system:resume_session",
              trigger: { type: "schedule" },
              lastRun: status ? { status } : null,
            },
          ],
        },
        "chat",
      );
    for (const status of ["error", "running", undefined, "pending_approval"])
      await expect(clear(status)).rejects.toThrow("Unconfirmed check");
    expect((await clear(undefined, false)).left).toEqual([]);
    await expect(clear("error", false)).rejects.toThrow("Unconfirmed check");
    for (const status of ["success", "cancelled"]) expect((await clear(status)).left).toEqual([]);
  });

  it("does not count queue time as silence and restarts the quiet period after activity", async () => {
    let ms = 0;
    const result = await waitForWake(
      {
        checkRunStatus: async (id) => {
          expect(id).toBe("original");
          return ms < 30000 ? undefined : ms < 40000 ? "running" : "success";
        },
        turns: async () => (ms === 50000 ? [{}] : []),
      },
      "chat",
      "original",
      () => ms,
      async (n) => {
        ms += n;
      },
    );
    expect(result).toBeNull();
    expect(ms).toBe(71000);
  });
  it("accepts a run that completed before the first poll", async () => {
    let ms = 0;
    const result = await waitForWake(
      { checkRunStatus: async () => "success", turns: async () => [] },
      "chat",
      "id",
      () => ms,
      async (n) => {
        ms += n;
      },
    );
    expect(result).toBeNull();
    expect(ms).toBe(20000);
  });
  it("leaves ordinary batches alone and requires separate serial checks", () => {
    const checks = { row: "checks" };
    const task = { row: "heavy-task" };
    expect(() => assertCheckBatch([task], 3)).not.toThrow();
    expect(() => assertCheckBatch([checks, checks], 1)).not.toThrow();
    expect(() => assertCheckBatch([task, checks], 1)).toThrow("separately");
    expect(() => assertCheckBatch([{ ...checks, wake: {} }], 1, 2)).toThrow("--runs 1");
    expect(() => assertCheckBatch([checks], 1, 2)).not.toThrow();
    expect(() => assertCheckBatch([checks], 2)).toThrow("concurrency");
  });
  it("scores a cancelled run but halts on a possible retry", async () => {
    const run = (status: string) =>
      waitForWake({ checkRunStatus: async () => status, turns: async () => [] }, "chat", "id");
    expect(await run("cancelled")).toBe("check run cancelled");
    await expect(run("error")).rejects.toThrow("may retry");
  });
  it("can continue after cancelling a direct check with no task", async () => {
    const left = [{ name: "check", at: 50, id: "direct", waitingFor: null, taskId: null }];
    let cancelled = false;
    const result = await clearChecks(
      {
        turns: async () => [],
        chatRoutines: async () => [],
        tasks: async () => [],
        checks: async () => (cancelled ? [] : left),
        stopTask: async () => {
          throw new Error("not a task");
        },
        cancelCheck: async () => {
          cancelled = true;
        },
      },
      "chat",
    );
    expect(result.left).toEqual(left);
    expect(cancelled).toBe(true);
  });
  it("aborts instead of continuing after an unconfirmed wake", async () => {
    for (const status of [undefined, "running", "success"]) {
      let ms = 0;
      await expect(
        waitForWake(
          {
            checkRunStatus: async () => status,
            turns: async () => (status === "success" ? [{}] : []),
          },
          "chat",
          "original",
          () => ms,
          async () => {
            ms += 60000;
          },
        ),
      ).rejects.toThrow("Wake did not settle");
    }
  });
  it("rejects a separate connection card alongside a text reply", () => {
    const reply = {
      role: "assistant",
      id: "1",
      createdAt: "",
      content: JSON.stringify([{ type: "text", text: "Hello" }]),
    };
    const card = { ...reply, id: "2", content: JSON.stringify([{ type: "connect_card" }]) };
    expect([reply].some(unexpectedCard)).toBe(false);
    expect([reply, card].some(unexpectedCard)).toBe(true);
  });
  it("stops scheduled tasks, then cancels leftover one-offs in the scenario chat", async () => {
    const check = { name: "check", at: 50, waitingFor: null, taskId: "task" };
    let pending: PendingCheck[] = [
      { ...check, id: "schedule", recurring: true },
      { ...check, id: "linked" },
      { ...check, id: "direct", taskId: null },
    ];
    const stopped: string[] = [];
    const cancelled: string[] = [];
    const task = { title: "task", status: "later" as const, endReason: null };
    await expect(
      clearChecks(
        {
          turns: async () => [],
          chatRoutines: async () => [],
          tasks: async () =>
            stopped.length
              ? []
              : [
                  { ...task, id: "task" },
                  { ...task, id: "own-wake" },
                  { ...task, id: "working", status: "active" },
                  { ...task, id: "waiting", status: "needs_you" },
                  { ...task, id: "done", status: "ended" },
                ],
          checks: async () => pending,
          stopTask: async (chat, id) => {
            stopped.push(chat + "/" + id);
            pending = pending.filter((c) => c.id !== "schedule");
          },
          cancelCheck: async (chat, id) => {
            cancelled.push(chat + "/" + id);
            pending = pending.filter((c) => c.id !== id);
          },
        },
        "fixture",
      ),
    ).rejects.toThrow(UnexpectedTask);
    expect(stopped).toEqual([
      "fixture/task",
      "fixture/own-wake",
      "fixture/working",
      "fixture/waiting",
    ]);
    expect(cancelled).toEqual(["fixture/linked", "fixture/direct"]);
    expect(pending).toEqual([]);
  });
  it("blocks the next scenario if a stop has not settled", async () => {
    await expect(
      clearChecks(
        {
          turns: async () => [],
          chatRoutines: async () => [],
          tasks: async () => [{ id: "worker", title: "task", status: "active", endReason: null }],
          checks: async () => [],
          stopTask: async () => {},
          cancelCheck: async () => {},
        },
        "fixture",
      ),
    ).rejects.toThrow("work still active");
  });
  it("blocks the next scenario when a schedule remains", async () => {
    await expect(
      clearChecks(
        {
          turns: async () => [],
          chatRoutines: async () => [],
          tasks: async () => [],
          checks: async () => [
            {
              id: "schedule",
              recurring: true,
              name: "check",
              at: 50,
              waitingFor: null,
              taskId: "task",
            },
          ],
          stopTask: async () => {},
          cancelCheck: async () => {},
        },
        "fixture",
      ),
    ).rejects.toThrow("checks still pending");
  });
});
