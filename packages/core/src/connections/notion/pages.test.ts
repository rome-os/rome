import { describe, expect, it, rs } from "@rstest/core";
import type { Act } from "../types.js";
import { notionPages } from "./pages.js";

const ID = (n: number) => `0000000000000000000000000000${String(n).padStart(4, "0")}`;

function page(n: number, title: string, parent: Record<string, unknown>, extra = {}) {
  return {
    object: "page",
    id: ID(n),
    parent,
    properties: { Name: { type: "title", title: [{ plain_text: title }] } },
    ...extra,
  };
}

const TOP = { type: "workspace", workspace: true };
const under = (n: number) => ({ type: "page_id", page_id: ID(n) });

function setup(replies: { status: number; data: unknown }[]) {
  let clock = 0;
  const queue = [...replies];
  const invoke = rs.fn(async () => {
    const reply = queue.shift() ?? replies[replies.length - 1];
    return { ...reply, headers: {} };
  });
  const act: Act = { operations: () => [], invoke };
  const read = notionPages({ now: () => clock });
  return {
    read: () => read({ id: "notion-1", act }),
    invoke,
    tick: (ms: number) => void (clock += ms),
  };
}

const listed = (results: unknown[], next?: string) => ({
  status: 200,
  data: { results, has_more: next !== undefined, next_cursor: next ?? null },
});

describe("notionPages", () => {
  it("names the pages shared with Rome, not their sub-pages", async () => {
    const { read } = setup([
      listed([
        page(1, "Roadmap", TOP),
        page(2, "Q1 goals", under(1)),
        // Shared on its own: its parent page is not shared.
        page(3, "Meeting notes", under(99)),
        { object: "database", id: ID(4), parent: under(98), title: [{ plain_text: "Tasks" }] },
        // A row of the shared database.
        page(5, "Fix login", { type: "database_id", database_id: ID(4) }),
        // In a column of a shared page.
        page(6, "Column page", { type: "block_id", block_id: ID(97) }),
        page(7, "Old", TOP, { in_trash: true }),
      ]),
    ]);
    expect(await read()).toEqual({
      titles: ["Roadmap", "Meeting notes", "Tasks"],
      count: 3,
      more: false,
    });
  });

  it("matches parents whatever their dashes", async () => {
    const dashed = "00000000-0000-0000-0000-000000000001";
    const { read } = setup([
      listed([page(1, "Roadmap", TOP), page(2, "Sub", { type: "page_id", page_id: dashed })]),
    ]);
    expect((await read())?.count).toBe(1);
  });

  it("reads the next pages of results, and says when it stopped short", async () => {
    const { read, invoke } = setup([
      listed([page(1, "A", TOP)], "c1"),
      listed([page(2, "B", TOP)], "c2"),
      listed([page(3, "C", TOP), page(4, "D", TOP)], "c3"),
    ]);
    expect(await read()).toEqual({ titles: ["A", "B", "C"], count: 4, more: true });
    expect(invoke).toHaveBeenCalledTimes(3);
    const bodies = invoke.mock.calls.map(
      (call) => (call as unknown as [{ input: { body: Record<string, unknown> } }])[0].input.body,
    );
    expect(bodies.map((body) => body.start_cursor)).toEqual([undefined, "c1", "c2"]);
  });

  it("names the pages in blocks when every page Rome reaches sits in one", async () => {
    const { read } = setup([
      listed([
        page(1, "In a toggle", { type: "block_id", block_id: ID(97) }),
        page(2, "Its sub-page", under(1)),
      ]),
    ]);
    expect(await read()).toEqual({ titles: ["In a toggle"], count: 1, more: false });
  });

  it("keeps the answer 15 seconds, so a reconnect's new pages show soon", async () => {
    const { read, invoke, tick } = setup([listed([]), listed([page(1, "A", TOP)])]);
    expect(await read()).toEqual({ titles: [], count: 0, more: false });
    tick(14_000);
    await read();
    expect(invoke).toHaveBeenCalledTimes(1);
    tick(1_000);
    expect((await read())?.titles).toEqual(["A"]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("answers nothing, and keeps nothing, when Notion refuses or fails", async () => {
    const { read, invoke } = setup([
      { status: 500, data: { message: "down" } },
      listed([page(1, "A", TOP)]),
    ]);
    expect(await read()).toBeNull();
    expect((await read())?.titles).toEqual(["A"]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("answers nothing when the call throws, such as a refused token", async () => {
    const act: Act = {
      operations: () => [],
      invoke: async () => {
        throw new Error("Notion refused the access token.");
      },
    };
    expect(await notionPages()({ id: "notion-1", act })).toBeNull();
  });

  it("answers nothing for a connection with no actor", async () => {
    expect(await notionPages()({ id: "notion-1", act: null })).toBeNull();
  });

  it("shows the last answer while a newer read is slow", async () => {
    let clock = 0;
    let answer: (value: unknown) => void = () => {};
    let calls = 0;
    const act: Act = {
      operations: () => [],
      invoke: () => {
        calls++;
        if (calls === 1) return Promise.resolve({ ...listed([page(1, "A", TOP)]), headers: {} });
        return new Promise((resolve) => {
          answer = resolve;
        }) as never;
      },
    };
    const read = notionPages({ now: () => clock, waitMs: 10 });
    expect((await read({ id: "notion-1", act }))?.titles).toEqual(["A"]);
    clock += 15_000;
    expect((await read({ id: "notion-1", act }))?.titles).toEqual(["A"]);
    answer({ ...listed([page(2, "B", TOP)]), headers: {} });
    expect((await read({ id: "notion-1", act }))?.titles).toEqual(["B"]);
  });

  it("shows the last answer when a newer read fails", async () => {
    const { read, tick } = setup([
      listed([page(1, "A", TOP)]),
      { status: 429, data: { message: "rate limited" } },
    ]);
    expect((await read())?.titles).toEqual(["A"]);
    tick(15_000);
    expect((await read())?.titles).toEqual(["A"]);
  });

  it("keeps a newer answer when an older read finishes late", async () => {
    let clock = 0;
    const pending: ((value: unknown) => void)[] = [];
    const act: Act = {
      operations: () => [],
      invoke: () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }) as never,
    };
    const read = notionPages({ now: () => clock, waitMs: 10 });
    const look = () => read({ id: "notion-1", act });
    await look();
    clock += 15_000;
    await look();
    pending[1]?.({ ...listed([page(2, "New", TOP)]), headers: {} });
    expect((await look())?.titles).toEqual(["New"]);
    pending[0]?.({ ...listed([page(1, "Old", TOP)]), headers: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    clock += 15_000;
    // The next read is slow, so the last answer stands in.
    expect((await look())?.titles).toEqual(["New"]);
  });

  it("stops waiting on a slow Notion, and shows the answer on the next look", async () => {
    let answer: (value: unknown) => void = () => {};
    const act: Act = {
      operations: () => [],
      invoke: () =>
        new Promise((resolve) => {
          answer = resolve;
        }) as never,
    };
    const read = notionPages({ waitMs: 10 });
    expect(await read({ id: "notion-1", act })).toBeNull();
    answer({ ...listed([page(1, "A", TOP)]), headers: {} });
    expect((await read({ id: "notion-1", act }))?.titles).toEqual(["A"]);
  });
});
