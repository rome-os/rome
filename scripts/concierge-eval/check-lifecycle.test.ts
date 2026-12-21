import { describe, it, expect } from "@rstest/core";
import { clearChecks, unexpectedCard, waitForWake } from "./check-lifecycle.js";
import type { PendingCheck } from "./api.js";

describe("check lifecycle", () => {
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
  it("does not pass a failed run", async () => {
    for (const status of ["cancelled", "error"]) {
      let ms = 0;
      expect(
        await waitForWake(
          { checkRunStatus: async () => status, turns: async () => [] },
          "chat",
          "id",
          () => ms,
          async () => {
            ms += 60000;
          },
        ),
      ).not.toBeNull();
    }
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
    const { left } = await clearChecks(
      {
        turns: async () => [],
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
    );
    expect(left).toHaveLength(3);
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
