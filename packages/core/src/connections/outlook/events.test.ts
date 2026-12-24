import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import type { MailFailed, MailPage, MailRefused } from "../mail-events.js";
import { NoAnswer } from "../service-adapter.js";
import { Mailbox, OUTLOOK_ADDRESS } from "./api.js";
import { outlookMail, type OutlookPlace } from "./events.js";
import { OUTLOOK_SUBSCRIPTION_RESOURCE } from "./subscription.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const HOUR = 60 * 60_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();

beforeEach(() => {
  rs.useFakeTimers({ toFake: ["Date"] });
  rs.setSystemTime(NOW);
});
afterEach(() => {
  rs.useRealTimers();
  rs.unstubAllGlobals();
});

const outlook = () => outlookMail(new Mailbox(OUTLOOK_ADDRESS, "test-token"), undefined);
const run = <A>(call: Effect.Effect<A, MailRefused | MailFailed>) => Effect.runPromise(call);

describe("Outlook's changes", () => {
  const DELTA = `${OUTLOOK_ADDRESS}/v1.0/me/mailFolders/inbox/messages/delta`;
  type Answer = { status?: number; data?: Record<string, unknown> | "" };
  const page = (value: unknown[], link: { next?: string; delta?: string } = { delta: "d2" }) => ({
    data: {
      value,
      ...(link.next ? { "@odata.nextLink": `${DELTA}?$skiptoken=${link.next}` } : {}),
      ...(link.delta ? { "@odata.deltaLink": `${DELTA}?$deltatoken=${link.delta}` } : {}),
    },
  });
  const message = (id: string, receivedDateTime = ago(0.1)) => ({ id, receivedDateTime });
  const READ_TO = (over: Partial<OutlookPlace> = {}): OutlookPlace => ({
    link: { $deltatoken: "d1" },
    since: ago(48),
    floor: ago(2),
    ...over,
  });

  /** Reads on from `place` to the end. */
  async function changes(place: OutlookPlace, answers: Answer[]) {
    const queries: Record<string, string>[] = [];
    rs.stubGlobal("fetch", async (url: URL) => {
      expect(`${url.origin}${url.pathname}`).toBe(DELTA);
      queries.push(Object.fromEntries(url.searchParams));
      const { status = 200, data = {} } = answers.shift() ?? {};
      return data === "" ? new Response("", { status }) : Response.json(data, { status });
    });
    const pages: MailPage<OutlookPlace>[] = [];
    for (let next: OutlookPlace | undefined = place; next; next = pages.at(-1)?.next)
      pages.push(await run(outlook().changes(next)));
    return {
      pages,
      queries,
      ids: pages.flatMap(({ mails }) => mails.map(({ messageId }) => messageId)),
      place: pages.at(-1)!.place,
    };
  }

  it("of a first round are the mail received since the watch began, then come from its delta link", async () => {
    const since = "2026-12-22T11:59:00.000Z";
    const first = await changes({ link: null, since }, [
      page([message("AAMk+a/b=", new Date(NOW).toISOString())]),
    ]);
    expect(first.queries).toEqual([
      {
        changeType: "created",
        $select: "id,receivedDateTime",
        $filter: `receivedDateTime ge ${since}`,
      },
    ]);
    expect(first.pages).toEqual([
      {
        mails: [{ messageId: "AAMk+a/b=" }],
        place: { link: { $deltatoken: "d2" }, since, floor: ago(1) },
      },
    ]);
    const next = await changes(first.place, [page([])]);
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
    expect(pages.map(({ place }) => place)).toEqual([
      // The round is not whole yet, so its floor stays.
      { link: { $skiptoken: "p2" }, since: ago(48), floor: ago(2) },
      { link: { $deltatoken: "d2" }, since: ago(48), floor: ago(1) },
    ]);
  });

  it("start a new round from the floor when Graph no longer knows the token", async () => {
    for (const refused of [
      { status: 410 },
      { status: 410, data: "" as const },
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
    await expect(changes(READ_TO(), [{ status: 503 }])).rejects.toBeInstanceOf(NoAnswer);
    // A first round has no token to refuse.
    await expect(changes({ link: null, since: ago(1) }, [{ status: 400 }])).rejects.toBeInstanceOf(
      NoAnswer,
    );
  });

  it("follow only Graph's own links", async () => {
    const { place } = await changes(READ_TO(), [
      { data: { value: [], "@odata.deltaLink": "https://evil.test/delta?$deltatoken=x" } },
    ]);
    expect(place).toEqual(READ_TO());
    // A delta link may carry a skip token.
    const { place: skip } = await changes(READ_TO(), [
      { data: { value: [], "@odata.deltaLink": `${DELTA}?$skiptoken=after` } },
    ]);
    expect(skip.link).toEqual({ $skiptoken: "after" });
  });
});

describe("Outlook's subscription", () => {
  const STATE = "v1.box.mac";
  const NOTIFY = "https://microsoft.gateway.test/microsoft/notify";
  const GATEWAY = {
    notificationUrl: NOTIFY,
    lifecycleNotificationUrl: "https://microsoft.gateway.test/microsoft/lifecycle",
    clientState: STATE,
  };
  const KEPT = { subscriptionId: "sub-1", clientState: STATE, notificationUrl: NOTIFY };
  type Route = () => Response;

  /** Stands in for Graph by `METHOD path`; a list answers one after another. */
  function graph(routes: Record<string, Route | Route[]>) {
    const calls: { key: string; body: Record<string, unknown> | null }[] = [];
    rs.stubGlobal("fetch", async (url: URL, init: RequestInit = {}) => {
      const key = `${init.method ?? "GET"} ${url.pathname.replace("/v1.0/subscriptions", "")}`;
      calls.push({ key, body: init.body ? JSON.parse(String(init.body)) : null });
      const route = routes[key];
      if (!route) throw new Error(`unexpected ${key}`);
      return Array.isArray(route) ? route.shift()!() : route();
    });
    return calls;
  }
  const created: Route = () => Response.json({ id: "sub-new" }, { status: 201 });
  const conflict: Route = () => Response.json({}, { status: 409 });
  const gone: Route = () => new Response(null, { status: 204 });
  const inbox = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    resource: OUTLOOK_SUBSCRIPTION_RESOURCE,
    changeType: "created",
    notificationUrl: NOTIFY,
    clientState: null,
    ...over,
  });
  const announce = (renewal?: Record<string, string>) => run(outlook().announce(GATEWAY, renewal));

  it("is made on the inbox for the gateway, and reading starts a minute before now", async () => {
    const calls = graph({ "POST ": created });
    expect(await announce()).toEqual({
      place: { link: null, since: "2026-12-22T11:59:00.000Z" },
      renewal: { ...KEPT, subscriptionId: "sub-new" },
    });
    expect(calls).toMatchObject([
      {
        body: {
          changeType: "created",
          resource: OUTLOOK_SUBSCRIPTION_RESOURCE,
          ...GATEWAY,
          // Graph keeps one for under seven days.
          expirationDateTime: ago(-72),
        },
      },
    ]);
  });

  it("is renewed, and made again when Graph no longer has it", async () => {
    const calls = graph({ "PATCH /sub-1": () => Response.json({ id: "sub-1" }) });
    expect((await announce(KEPT)).renewal).toEqual(KEPT);
    expect(calls).toEqual([{ key: "PATCH /sub-1", body: { expirationDateTime: ago(-72) } }]);
    graph({ "PATCH /sub-1": () => Response.json({}, { status: 404 }), "POST ": created });
    expect((await announce(KEPT)).renewal).toMatchObject({ subscriptionId: "sub-new" });
  });

  it("is made again when the gateway's clientState or URL changed", async () => {
    for (const changed of [
      { clientState: "v1.old.mac" },
      { notificationUrl: `${NOTIFY}?key=old` },
    ]) {
      const calls = graph({ "DELETE /sub-1": gone, "POST ": created });
      expect((await announce({ ...KEPT, ...changed })).renewal).toEqual({
        ...KEPT,
        subscriptionId: "sub-new",
      });
      expect(calls.map(({ key }) => key)).toEqual(["DELETE /sub-1", "POST "]);
    }
  });

  it("is the one another Rome on the mailbox made, which Graph answers with 409", async () => {
    const calls = graph({
      "POST ": conflict,
      "GET ": () =>
        Response.json({
          value: [
            inbox("other", { resource: "me/events" }),
            inbox("shared", { resource: "Users/x/mailFolders('Inbox')/messages" }),
          ],
        }),
      "PATCH /shared": () => Response.json({ id: "shared" }),
    });
    expect((await announce()).renewal).toMatchObject({ subscriptionId: "shared" });
    expect(calls.at(-1)?.key).toBe("PATCH /shared");
  });

  it("replaces one on the inbox that posts elsewhere, such as to a URL of the gateway's former key", async () => {
    const calls = graph({
      "POST ": [conflict, created],
      "GET ": () =>
        Response.json({ value: [inbox("stale", { notificationUrl: `${NOTIFY}?key=former` })] }),
      "DELETE /stale": gone,
    });
    expect((await announce()).renewal).toMatchObject({ subscriptionId: "sub-new" });
    expect(calls.map(({ key }) => key)).toEqual(["POST ", "GET ", "DELETE /stale", "POST "]);
  });

  it("is refused in words when Graph refuses it, and tried again when Graph is down", async () => {
    graph({ "POST ": () => Response.json({ error: { code: "x" } }, { status: 400 }) });
    await expect(announce()).rejects.toMatchObject({
      _tag: "MailRefused",
      message: expect.stringContaining("Microsoft refused to announce this mailbox (400)"),
    });
    graph({ "POST ": () => Response.json({}, { status: 503 }) });
    await expect(announce()).rejects.toBeInstanceOf(NoAnswer);
  });
});
