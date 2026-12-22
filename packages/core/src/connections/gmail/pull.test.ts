import { describe, expect, it, rs } from "@rstest/core";
import { PullFailed, PullOverLimit } from "../pull.js";
import { gmailPull } from "./pull.js";
import { GmailUsage } from "./usage.js";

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

function pullOf(answers: Record<string, unknown>) {
  const request = rs.fn(async (path: string, _query?: Record<string, string | number>) => {
    const name = path.slice("/gmail/v1/users/me".length);
    if (name === "/profile") return { status: 200, data: { emailAddress: "Me@x.io" }, headers: {} };
    const data = answers[name];
    return typeof data === "number"
      ? { status: data, data: null, headers: {} }
      : { status: 200, headers: {}, ...(data as { data: unknown }) };
  });
  return { pull: gmailPull(request, new GmailUsage()), request };
}

describe("Gmail pull", () => {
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

  it("reads the same content whatever labels the mail carries now", async () => {
    const inbox = pullOf({ "/messages/m1": { data: message() } });
    const archived = pullOf({ "/messages/m1": { data: message({ labelIds: [] }) } });
    const [item] = await inbox.pull.read(["m1"], signal);
    expect(await archived.pull.read(["m1"], signal)).toEqual([item]);
    expect(item).toEqual({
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
    const items = await pull.read(["m2", "m1"], signal, { body: true });
    expect(items).toHaveLength(1);
    expect(items[0]?.body).toEqual({ text: "full text", truncated: false, attachments: [] });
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
