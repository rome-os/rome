import { describe, expect, it, rs } from "@rstest/core";
import type { MailChanges } from "../mail-watch.js";
import { PullFailed } from "../pull.js";
import { outlookWatch } from "./watch.js";

const GRAPH = "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta";
const NOW = Date.parse("2026-12-22T12:00:00Z");
const HOUR = 60 * 60_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

type Position = Parameters<typeof outlookWatch.changes>[1];
type Answer = { status?: number; data?: Record<string, unknown> };

const page = (value: unknown[], link: { next?: string; delta?: string } = { delta: "d2" }) => ({
  data: {
    value,
    ...(link.next ? { "@odata.nextLink": `${GRAPH}?$skiptoken=${link.next}` } : {}),
    ...(link.delta ? { "@odata.deltaLink": `${GRAPH}?$deltatoken=${link.delta}` } : {}),
  },
});
const message = (id: string, receivedDateTime = ago(0.1)) => ({ id, receivedDateTime });
const READ_TO = (over: Partial<Position> = {}): Position => ({
  link: { $deltatoken: "d1" },
  since: ago(48),
  floor: ago(2),
  ...over,
});

async function changes(position: Position, answers: Answer[]) {
  const read = rs.fn(async (_path: string, _query?: Record<string, string | number>) => ({
    status: 200,
    data: {},
    ...answers.shift(),
  }));
  const pages: MailChanges<Position>[] = [];
  for await (const each of outlookWatch.changes(read, position, NOW)) pages.push(each);
  return {
    pages,
    read,
    ids: pages.flatMap(({ mails }) => mails.map(({ messageId }) => messageId)),
    queries: read.mock.calls.map(([, query]) => query),
  };
}

describe("Outlook's changes", () => {
  it("of a first round are the mail received since the watch began, then come from its delta link", async () => {
    const start = outlookWatch.start({}, NOW);
    expect(start).toEqual({ link: null, since: "2026-12-22T11:59:00.000Z" });
    const at = new Date(NOW).toISOString();
    const { pages, read } = await changes(start, [page([message("AAMk+a/b=", at)])]);
    expect(read.mock.calls).toEqual([
      [
        "/v1.0/me/mailFolders/inbox/messages/delta",
        {
          changeType: "created",
          $select: "id,receivedDateTime",
          $filter: "receivedDateTime ge 2026-12-22T11:59:00.000Z",
        },
      ],
    ]);
    expect(pages).toEqual([
      {
        mails: [{ messageId: "AAMk+a/b=" }],
        position: { link: { $deltatoken: "d2" }, since: start.since, floor: ago(1) },
      },
    ]);
    const next = await changes(pages[0]!.position, [page([])]);
    expect(next.queries).toEqual([{ $deltatoken: "d2" }]);
  });

  it("leave out what left the inbox, and older mail that was only marked read", async () => {
    const { ids } = await changes(READ_TO(), [
      page([
        { id: "gone", "@removed": { reason: "deleted" } },
        message("read before", ago(3)),
        { id: "no date" },
        message("late", ago(1.5)),
        message("new"),
      ]),
    ]);
    expect(ids).toEqual(["late", "new"]);
    // A new watch keeps to where it began, even within its first hour.
    const { ids: first } = await changes(READ_TO({ since: ago(0.2), floor: ago(0.9) }), [
      page([message("before", ago(0.5)), message("after")]),
    ]);
    expect(first).toEqual(["after"]);
  });

  it("read every page, keeping the place of each", async () => {
    const { pages, queries, ids } = await changes(READ_TO(), [
      page([message("m1")], { next: "p2" }),
      page([message("m2")]),
    ]);
    expect(ids).toEqual(["m1", "m2"]);
    expect(queries).toEqual([{ $deltatoken: "d1" }, { $skiptoken: "p2" }]);
    expect(pages.map(({ position }) => position)).toEqual([
      // The round is not whole yet, so its floor stays.
      { link: { $skiptoken: "p2" }, since: ago(48), floor: ago(2) },
      { link: { $deltatoken: "d2" }, since: ago(48), floor: ago(1) },
    ]);
  });

  it("start a new round from the floor when Graph no longer knows the token", async () => {
    for (const refused of [
      { status: 410 },
      { status: 400 },
      { status: 404 },
      { status: 403, data: { error: { code: "syncStateInvalid" } } },
    ]) {
      const { queries, ids } = await changes(READ_TO(), [refused, page([message("missed")])]);
      expect(queries[1]).toMatchObject({ $filter: `receivedDateTime ge ${ago(2)}` });
      expect(ids).toEqual(["missed"]);
    }
    // Back to where the watch began when no round has ended, and never over a day.
    const noFloor = READ_TO({ floor: undefined, since: ago(5) });
    expect((await changes(noFloor, [{ status: 410 }, page([])])).queries[1]).toMatchObject({
      $filter: `receivedDateTime ge ${ago(5)}`,
    });
    const long = READ_TO({ floor: ago(900), since: ago(999) });
    expect((await changes(long, [{ status: 410 }, page([])])).queries[1]).toMatchObject({
      $filter: `receivedDateTime ge ${ago(24)}`,
    });
  });

  it("fail without a new place when Graph cannot be read", async () => {
    await expect(changes(READ_TO(), [{ status: 503 }])).rejects.toBeInstanceOf(PullFailed);
    // A first round has no token to refuse.
    await expect(changes({ link: null, since: ago(1) }, [{ status: 400 }])).rejects.toBeInstanceOf(
      PullFailed,
    );
  });

  it("follow only Graph's own links", async () => {
    const { pages } = await changes(READ_TO(), [
      { data: { value: [], "@odata.deltaLink": "https://evil.test/delta?$deltatoken=x" } },
    ]);
    expect(pages[0]?.position).toEqual(READ_TO());
    // A delta link may carry a skip token.
    const { pages: skip } = await changes(READ_TO(), [
      { data: { value: [], "@odata.deltaLink": `${GRAPH}?$skiptoken=after` } },
    ]);
    expect(skip[0]?.position.link).toEqual({ $skiptoken: "after" });
  });
});
