import { describe, expect, it } from "@rstest/core";
import { OPEN_TASKS_LISTED, conciergeOpenTasks } from "./open-tasks.js";

const task = (id: string, title: string, chatId: string, extra: Record<string, unknown> = {}) => ({
  row: { id, title, summary: null, sessionId: `chat-${id}`, createdAt: new Date(0), ...extra },
  chat: { id: `chat-${id}`, name: title },
  conciergeChat: { id: chatId, name: "Main chat", main: true },
  owner: "guardian",
  sourceMessageId: null,
});

function service(statuses: Record<string, { status: string; laterAt?: number | null }>) {
  const rows = [
    task("t1", "Flights", "main"),
    task("t2", "Hotels", "main", { summary: "Two options left" }),
    task("t3", "Visa", "main"),
    task("t4", "Elsewhere", "topic"),
  ];
  return {
    conciergeChat: async (chatId: string) => (chatId === "none" ? null : { id: chatId }),
    ownerOfChat: async () => "guardian",
    deps: {
      tasks: {
        repo: { listForAgent: async () => rows },
        statusOf: async (of: { id: string }[]) =>
          new Map(
            of.map((row) => [
              row.id,
              { endReason: null, laterAt: null, waitingSince: null, ...statuses[row.id] },
            ]),
          ),
      },
    },
  } as never;
}

describe("conciergeOpenTasks", () => {
  it("lists the chat's tasks that have not ended, by the status Rome derives", async () => {
    const due = Date.parse("2026-11-12T10:00:00Z");
    const open = await conciergeOpenTasks(
      service({
        t1: { status: "needs_you" },
        t2: { status: "later", laterAt: due },
        t3: { status: "ended" },
        t4: { status: "active" },
      }),
      "main",
    );
    expect(open).toBe(
      [
        "- t1 · Flights · needs_you",
        "- t2 · Hotels · later · check due 2026-11-12T10:00:00.000Z",
      ].join("\n"),
    );
  });

  it("lists the newest open tasks and counts the older ones past the limit", async () => {
    const many = Array.from({ length: OPEN_TASKS_LISTED + 2 }, (_, n) =>
      task(`t${n}`, `Task ${n}`, "main", { createdAt: new Date(n * 1000) }),
    );
    const open = await conciergeOpenTasks(
      {
        conciergeChat: async (chatId: string) => ({ id: chatId }),
        ownerOfChat: async () => "guardian",
        deps: {
          tasks: {
            repo: { listForAgent: async () => many },
            statusOf: async (of: { id: string }[]) =>
              new Map(of.map((row) => [row.id, { status: "active", laterAt: null }])),
          },
        },
      } as never,
      "main",
    );
    const lines = open?.split("\n") ?? [];
    expect(lines).toHaveLength(OPEN_TASKS_LISTED + 1);
    expect(lines[0]).toBe("- t2 · Task 2 · active");
    expect(lines.at(-1)).toBe("2 older open tasks are not listed; chat_list shows them.");
  });

  it("keeps the newer of two tasks made in the same second at the cut", async () => {
    // As the repository lists them: by second, then by id descending.
    const rows = [
      task("x1", "Newer", "main"),
      task("x0", "Older", "main"),
      ...Array.from({ length: OPEN_TASKS_LISTED - 1 }, (_, n) =>
        task(`a${n}`, `Task ${n}`, "main", { createdAt: new Date((n + 1) * 1000) }),
      ),
    ];
    const open = await conciergeOpenTasks(
      {
        conciergeChat: async (chatId: string) => ({ id: chatId }),
        ownerOfChat: async () => "guardian",
        deps: {
          tasks: {
            repo: { listForAgent: async () => rows },
            statusOf: async (of: { id: string }[]) =>
              new Map(of.map((row) => [row.id, { status: "active", laterAt: null }])),
          },
        },
      } as never,
      "main",
    );
    expect(open).toContain("- x1 · Newer · active");
    expect(open).not.toContain("x0");
  });

  it("is null when every task ended, or for no Concierge chat", async () => {
    const ended = service({
      t1: { status: "ended" },
      t2: { status: "ended" },
      t3: { status: "ended" },
    });
    expect(await conciergeOpenTasks(ended, "main")).toBeNull();
    expect(await conciergeOpenTasks(service({}), "none")).toBeNull();
  });
});
