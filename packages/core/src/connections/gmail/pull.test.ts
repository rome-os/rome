import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { settled } from "../actor/messaging-client.js";
import { pullFrom } from "../mail-reader.js";
import { PullFailed, PullOverLimit } from "../pull.js";
import { gmailPull } from "./pull.js";
import { GmailUsage } from "./usage.js";

type Query = Record<string, string | number>;
const signal = new AbortController().signal;
const message = (over: Record<string, unknown> = {}) => ({
  id: "m1",
  threadId: "t1",
  labelIds: ["INBOX", "CATEGORY_PROMOTIONS"],
  internalDate: "1000",
  snippet: "Tom &amp; Ana\u200b",
  payload: {
    headers: [
      { name: "From", value: "Ana <Notifications@x.io>" },
      { name: "To", value: "Me <ME@x.io>" },
      { name: "Subject", value: "Hello  there" },
      { name: "List-Id", value: "<list.x.io>" },
    ],
    mimeType: "text/plain",
    body: { data: Buffer.from("full text").toString("base64url") },
  },
  ...over,
});

/** The pull of a mailbox that answers so, as its callers use it. */
function pullWith(
  answer: (path: string, query?: Query) => ReturnType<Parameters<typeof gmailPull>[0]["read"]>,
) {
  const pull = gmailPull({
    read: (path, query) => answer(path, query as Query),
    usage: new GmailUsage(),
  });
  return pullFrom(pull, settled);
}

function pullOf(answers: Record<string, unknown>) {
  const request = rs.fn(async (path: string, _query?: Query) => {
    const name = path.slice("/gmail/v1/users/me".length);
    if (name === "/profile") return { status: 200, data: { emailAddress: "Me@x.io" }, headers: {} };
    const data = answers[name];
    return typeof data === "number"
      ? { status: data, data: null, headers: {} }
      : { status: 200, headers: {}, ...(data as { data: unknown }) };
  });
  return { pull: pullWith((path, query) => Effect.promise(() => request(path, query))), request };
}

describe("Gmail pull", () => {
  it("names its account as Gmail does, in lower case", async () => {
    const { pull, request } = pullOf({});
    expect(await pull.address(signal)).toBe("me@x.io");
    await pull.address(signal);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("lists the inbox first, then received mail outside it, and says which is which", async () => {
    const { pull, request } = pullOf({ "/messages": { data: { messages: [{ id: "a" }] } } });
    const ask = { since: 10_500, until: 20_900, limit: 5, signal };
    const inbox = await pull.list(ask);
    expect(inbox.refs).toEqual([{ id: "a", version: "1", state: [] }]);
    const rest = await pull.list({ ...ask, cursor: inbox.next });
    expect(rest).toEqual({ refs: [{ id: "a", version: "1", state: ["not-in-inbox"] }] });
    expect(request.mock.calls.map(([, query]) => query)).toEqual([
      { q: "in:inbox after:9 before:20", maxResults: 5 },
      { q: "-in:inbox -in:sent -in:drafts -in:chats after:9 before:20", maxResults: 5 },
    ]);
  });

  it("follows Gmail's page token within a place", async () => {
    const { pull, request } = pullOf({
      "/messages": { data: { messages: [{ id: "a" }], nextPageToken: "p2" } },
    });
    const ask = { since: 0, until: 1_000, signal };
    const { next } = await pull.list({ ...ask, cursor: "elsewhere:p1" });
    expect(request.mock.calls[0]?.[1]).toMatchObject({ pageToken: "p1" });
    expect(next).toBe("elsewhere:p2");
  });

  it("searches kept mail of any age, and tells each mail's state by its labels", async () => {
    const { pull, request } = pullOf({
      "/messages": {
        data: { messages: ["d", "gone", "c", "b"].map((id) => ({ id })), nextPageToken: "p2" },
      },
      "/messages/d": { data: message({ id: "d", labelIds: [], internalDate: "12000" }) },
      "/messages/gone": 404,
      "/messages/c": { data: message({ id: "c", labelIds: ["SENT"], internalDate: "11000" }) },
      "/messages/b": { data: message({ id: "b", internalDate: "10500" }) },
    });
    const find = { words: 'offer "start date" re:hi OR', from: "Ana ana@x.io", since: 10_500 };
    const { refs, next } = await pull.list({ find, limit: 4, cursor: "p1", signal });
    expect(refs.map(({ id, state }) => [id, state])).toEqual([
      ["d", ["not-in-inbox"]],
      ["c", ["not-in-inbox", "sent"]],
      ["b", ["promotions"]],
    ]);
    expect(refs[0]?.item).toMatchObject({ id: "d", title: "Hello there" });
    expect(next).toBe("p2");
    expect(request.mock.calls.find(([path]) => path.endsWith("/messages"))?.[1]).toEqual({
      q: 'offer "start date" "re:hi" "OR" from:(Ana "ana@x.io") -in:drafts -in:chats after:9',
      maxResults: 4,
      pageToken: "p1",
    });
  });

  it("ends the other reads of a search once Gmail is over its limit", async () => {
    const ended: string[] = [];
    const answer = (status: number, data: unknown) => Effect.succeed({ status, data, headers: {} });
    const pull = pullWith((path) => {
      const name = path.slice("/gmail/v1/users/me".length);
      if (name === "/profile") return answer(200, { emailAddress: "me@x.io" });
      if (name === "/messages") return answer(200, { messages: [{ id: "slow" }, { id: "over" }] });
      return name === "/messages/over"
        ? answer(429, null)
        : Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => ended.push(name))));
    });
    await expect(pull.list({ find: { words: "hi" }, signal })).rejects.toBeInstanceOf(
      PullOverLimit,
    );
    expect(ended).toEqual(["/messages/slow"]);
  });

  it("lists a conversation newest first, without its drafts and deleted mail", async () => {
    const messages = [
      message({ id: "a", labelIds: ["SENT"], internalDate: "1000" }),
      message({ id: "b", labelIds: ["INBOX"], internalDate: "2000" }),
      message({ id: "c", labelIds: ["TRASH"], internalDate: "3000" }),
      message({ id: "d", labelIds: ["DRAFT"], internalDate: "4000" }),
    ];
    const { pull } = pullOf({ "/threads/t1": { data: { messages } }, "/threads/none": 404 });
    const first = await pull.list({ find: { thread: "t1" }, limit: 1, signal });
    expect(first.refs.map(({ id, state }) => [id, state])).toEqual([["b", []]]);
    const rest = await pull.list({ find: { thread: "t1" }, limit: 1, cursor: first.next, signal });
    expect(rest.refs.map(({ id, state }) => [id, state])).toEqual([
      ["a", ["not-in-inbox", "sent"]],
    ]);
    expect(rest.next).toBeUndefined();
    expect(await pull.list({ find: { thread: "none" }, signal })).toEqual({ refs: [] });
  });

  it("reads the labels a mail carries now as its state, apart from its content", async () => {
    const read = async (labelIds: string[]) =>
      (
        await pullOf({ "/messages/m1": { data: message({ labelIds }) } }).pull.read(["m1"], signal)
      )[0];
    const mail = await read(["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"]);
    expect(mail).toMatchObject({ id: "m1", version: "1", state: ["promotions"] });
    const later = await read(["TRASH", "SPAM", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"]);
    expect(later?.state).toEqual(["not-in-inbox", "deleted", "spam", "social", "forums"]);
    expect(later?.item).toEqual(mail?.item);
    expect(mail?.item).toEqual({
      id: "m1",
      version: "1",
      at: 1000,
      title: "Hello there",
      summary: "Tom & Ana",
      url: "https://mail.google.com/mail/u/0/#all/t1",
      hints: {
        from: "Ana <Notifications@x.io>",
        addressedTo: "direct",
        byYou: false,
        thread: "t1",
        labels: ["automated", "mailing-list"],
      },
    });
  });

  it("reads the full text only when asked, and leaves out deleted mail", async () => {
    const { pull, request } = pullOf({ "/messages/m1": { data: message() }, "/messages/m2": 404 });
    const mails = await pull.read(["m2", "m1"], signal, { body: true });
    expect(mails).toHaveLength(1);
    expect(mails[0]?.item.body).toEqual({ text: "full text", truncated: false, attachments: [] });
    expect(request.mock.calls.at(-1)?.[1]).toEqual({ format: "full" });
  });

  it("does not take a list it cannot find for an empty mailbox", async () => {
    const { pull } = pullOf({ "/messages": 404 });
    await expect(pull.list({ since: 0, until: 1, signal })).rejects.toBeInstanceOf(PullFailed);
  });

  it("tells a limit from a missing permission, which share a status", async () => {
    const refused = (reason: string) =>
      pullOf({
        "/messages/m1": { status: 403, data: { error: { errors: [{ reason }] } } },
      }).pull.read(["m1"], signal);
    await expect(refused("userRateLimitExceeded")).rejects.toBeInstanceOf(PullOverLimit);
    await expect(refused("insufficientPermissions")).rejects.toBeInstanceOf(PullFailed);
    await expect(pullOf({ "/messages/m1": 429 }).pull.read(["m1"], signal)).rejects.toBeInstanceOf(
      PullOverLimit,
    );
  });
});
