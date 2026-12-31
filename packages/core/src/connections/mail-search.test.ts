import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { Action } from "../apps/actions/types.js";
import { settled } from "./actor/messaging-client.js";
import { gmailReader } from "./gmail/adapter.js";
import { GMAIL_READ_SCOPE } from "./gmail/api.js";
import { type MailReader, pullFrom } from "./mail-reader.js";
import { MAIL_READ_ACTION, MAIL_SEARCH_ACTION, registerMailActions } from "./mail-search.js";
import { oauthKindOf } from "./oauth/descriptor.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Act } from "./types.js";
import { acting } from "./test-fixtures.js";

const HOUR = 3_600_000;
const credential = { material: { accessToken: "test-token" }, expiresAt: "never" as const };

let gmailId = "";
let gmailAct: Act;
let broken: string[];
let missing: string[];
/** Answers a Gmail or Graph call before the fake mailbox does. */
let refuse: (url: URL) => Response | undefined;
let calls: URL[];

/** Newest first, as Gmail lists them. */
const gmail = [
  { id: "g3", labelIds: ["INBOX"], at: 30 * HOUR },
  { id: "g2", labelIds: ["SENT"], at: 20 * HOUR },
  { id: "g1", labelIds: [], at: 10 * HOUR },
];

function answer(url: URL): Response {
  const path = url.pathname;
  const id = path.split("/").at(-1) ?? "";
  if (url.host === "graph.microsoft.com") {
    if (path === "/v1.0/me") return Response.json({ mail: "me@o.io" });
    if (path.includes("/mailFolders/")) return Response.json({ id: `id-${id}` });
    const mail = {
      id: "o1",
      parentFolderId: "id-sentitems",
      receivedDateTime: "2026-11-06T04:07:00Z",
      subject: "hey",
      body: { contentType: "html", content: "<p>Outlook <b>body</b></p>" },
    };
    if (id !== "messages") return Response.json({ ...mail, id });
    // The first page holds only deleted mail.
    if (!url.searchParams.has("$skip"))
      return Response.json({
        value: [{ ...mail, id: "gone", parentFolderId: "id-deleteditems" }],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$skip=1",
      });
    return Response.json({ value: [mail] });
  }
  if (id === "profile") return Response.json({ emailAddress: "me@x.io" });
  if (id === "messages") {
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const end = start + Number(url.searchParams.get("maxResults"));
    return Response.json({
      messages: gmail.slice(start, end).map(({ id }) => ({ id })),
      ...(end < gmail.length ? { nextPageToken: String(end) } : {}),
    });
  }
  const found = gmail.find((mail) => mail.id === id);
  if (!found) return Response.json({}, { status: 404 });
  return Response.json({
    id,
    threadId: "t1",
    labelIds: found.labelIds,
    internalDate: String(found.at),
    snippet: "preview",
    payload: {
      headers: [{ name: "Subject", value: `Subject ${id}` }],
      mimeType: "text/plain",
      body: { data: Buffer.from("full text").toString("base64url") },
    },
  });
}

beforeEach(() => {
  gmailId = crypto.randomUUID();
  gmailAct = acting(
    oauthDescriptor("google").adapter!.createClient(
      "https://gmail.googleapis.com",
      credential,
      gmailId,
    ),
  );
  broken = [];
  missing = [];
  refuse = () => undefined;
  calls = [];
  rs.stubGlobal("fetch", async (url: URL) => {
    calls.push(url);
    return refuse(url) ?? answer(url);
  });
});
afterEach(() => {
  rs.unstubAllGlobals();
});

const opened = (reader: MailReader, connection: string) =>
  pullFrom(
    reader.open({ connection, credential, scopes: [GMAIL_READ_SCOPE, "Mail.Read"] })!,
    settled,
  );

function run(name: string, args: Record<string, unknown>) {
  const actions = new Map<string, Action>();
  const connections = [
    {
      id: gmailId,
      connectionKind: "google",
      reader: oauthKindOf("google").mailReader!,
    },
    {
      id: "outlook",
      connectionKind: "microsoft",
      reader: oauthKindOf("microsoft").mailReader!,
    },
  ]
    .filter(({ connectionKind }) => !missing.includes(connectionKind))
    .map(({ reader, ...connection }) => {
      const isBroken = broken.includes(connection.connectionKind);
      return {
        ...connection,
        state: () => (isBroken ? "broken" : "working"),
        mail: { open: () => (isBroken ? null : opened(reader, connection.id)) },
      };
    });
  registerMailActions({ register: (action) => void actions.set(action.config.name, action) }, {
    all: () => connections,
    getDescriptor: (kind: string) => ({
      label: kind === "google" ? "Gmail" : "Outlook",
    }),
    grantOf: async () => ({ profile: { email: "Me@x.io" } }),
  } as unknown as ConnectionRegistry);
  return actions.get(name)!.execute(args);
}
interface Mailbox {
  service: string;
  mails?: { key: string; place: string }[];
  next?: string;
  error?: string;
}
async function search(args: Record<string, unknown>): Promise<Mailbox[]> {
  const result = await run(MAIL_SEARCH_ACTION, args);
  expect(result.status).toBe("ok");
  return (result as unknown as { data: { mailboxes: Mailbox[] } }).data.mailboxes;
}

describe("mail search", () => {
  it("finds inbox, sent and archived mail in every mailbox, and says where each is", async () => {
    const [inGmail, inOutlook] = await search({ words: "hey" });
    expect(inGmail?.mails).toEqual([
      expect.objectContaining({
        key: JSON.stringify([gmailId, "g3"]),
        at: new Date(30 * HOUR).toISOString(),
        subject: "Subject g3",
        preview: "preview",
        thread: "t1",
        place: "inbox",
      }),
      expect.objectContaining({ subject: "Subject g2", place: "sent" }),
      expect.objectContaining({ subject: "Subject g1", place: "other" }),
    ]);
    expect(inOutlook).toMatchObject({
      service: "Outlook",
      mails: [{ key: '["outlook","o1"]', subject: "hey", place: "sent" }],
    });
  });

  it("goes on past a page whose mails are all deleted", async () => {
    const [mailbox] = await search({ connectionId: "outlook", words: "hey" });
    expect(mailbox).toMatchObject({ mails: [{ subject: "hey" }] });
    expect(mailbox?.next).toBeUndefined();
  });

  it("goes on after the last mail of the page before", async () => {
    const [first] = await search({ connectionId: gmailId, limit: 2 });
    expect(first?.mails?.map(({ key }) => JSON.parse(key)[1])).toEqual(["g3", "g2"]);
    const [rest] = await search({ limit: 2, cursor: first?.next });
    expect(rest?.mails?.map(({ key }) => JSON.parse(key)[1])).toEqual(["g1"]);
    expect(rest?.next).toBeUndefined();
  });

  it("goes on with the same search from its cursor alone", async () => {
    const asked = () => calls.filter(({ pathname }) => pathname.endsWith("/messages"));
    const since = "1970-01-01T09:00:00Z";
    const [first] = await search({ connectionId: gmailId, words: "hey", since, limit: 1 });
    await search({ cursor: first?.next, limit: 1 });
    const [q, again] = asked().map(({ searchParams }) => searchParams.get("q"));
    expect(q).toContain("hey");
    expect(q).toContain("after:");
    expect(again).toBe(q);
    expect(asked()[1]?.searchParams.get("pageToken")).toBe("1");
  });

  it("does not wait behind background reads that used up their share", async () => {
    // Each full thread costs 120 of the 4,000 units.
    for (let read = 0; read < 34; read++)
      await gmailAct.callTool!("read", { path: "/gmail/v1/users/me/threads/t" });
    expect(opened(gmailReader, gmailId).backgroundWaitMs!(1)).toBeGreaterThan(0);
    const [mailbox] = await search({ connectionId: gmailId, words: "hey" });
    expect(mailbox?.mails).toHaveLength(3);
  });

  it("says that a broken mailbox was not searched, beside what the other holds", async () => {
    broken = ["google"];
    const [inGmail, inOutlook] = await search({ words: "hey" });
    expect(inGmail?.mails).toBeUndefined();
    expect(inGmail?.error).toContain("Gmail needs reconnecting");
    expect(inOutlook?.mails).toHaveLength(1);
  });

  it("fails when no mailbox could be searched", async () => {
    missing = ["microsoft"];
    refuse = () => Response.json({}, { status: 500 });
    expect(await run(MAIL_SEARCH_ACTION, { words: "hey" })).toEqual({
      status: "error",
      error: "Nothing was searched. Gmail could not be read: HTTP 500.",
    });
    refuse = () => Response.json({}, { status: 429 });
    expect(await run(MAIL_SEARCH_ACTION, { words: "hey" })).toMatchObject({
      error: expect.stringContaining("over its request limit"),
    });
    missing = ["microsoft", "google"];
    expect(await run(MAIL_SEARCH_ACTION, { words: "hey" })).toMatchObject({
      error: expect.stringContaining("No mailbox is connected"),
    });
  });

  it("says that a mailbox was not searched to the end when a match cannot be read", async () => {
    refuse = (url) =>
      url.pathname.endsWith("/g1") ? Response.json({}, { status: 429 }) : undefined;
    const [inGmail, inOutlook] = await search({ words: "hey" });
    expect(inGmail?.mails).toBeUndefined();
    expect(inGmail?.error).toBe("Gmail is over its request limit. Ask again in a minute.");
    expect(inOutlook?.mails).toHaveLength(1);
  });

  it("keeps what Outlook found before its maximum, and says that more may be missing", async () => {
    refuse = (url) =>
      url.pathname.endsWith("/me/messages")
        ? Response.json({
            value: Array.from({ length: 1000 }, (_, n) => ({
              id: `o${n}`,
              parentFolderId: n ? "id-deleteditems" : "id-inbox",
              receivedDateTime: "2026-11-06T04:07:00Z",
            })),
          })
        : undefined;
    const [mailbox] = await search({ connectionId: "outlook", words: "hey" });
    expect(mailbox?.mails).toHaveLength(1);
    expect(mailbox?.error).toContain("older ones may be missing");
  });

  it("refuses a search that a service could not take, before any call", async () => {
    for (const args of [
      { words: "!!!" },
      { thread: "t1" },
      { thread: "t1", words: "hey", connectionId: gmailId },
      { query: "hey" },
      { cursor: "p2" },
      { cursor: '[{},"p2"]', words: "hey" },
    ])
      expect(await run(MAIL_SEARCH_ACTION, args)).toMatchObject({ status: "error" });
    expect(calls).toEqual([]);
  });
});

describe("mail read", () => {
  it("reads one mail in full by its key, which an alert's record_key is too", async () => {
    expect(await run(MAIL_READ_ACTION, { key: JSON.stringify([gmailId, "g1"]) })).toMatchObject({
      status: "ok",
      data: {
        id: "g1",
        service: "Gmail",
        account: "me@x.io",
        subject: "Subject g1",
        body: { trust: "untrusted", text: "full text", truncated: false },
      },
    });
    const outlook = await run(MAIL_READ_ACTION, { key: '["outlook","a/b+="]' });
    expect(outlook).toMatchObject({ data: { body: { text: "Outlook body" } } });
    expect(calls.at(-1)?.pathname).toBe("/v1.0/me/messages/a%2Fb%2B%3D");
  });

  it("tells a deleted mail, a mailbox that is gone, and one that cannot be read apart", async () => {
    const read = (key: string) => run(MAIL_READ_ACTION, { key });
    const key = JSON.stringify([gmailId, "g1"]);
    expect(await read(JSON.stringify([gmailId, "none"]))).toMatchObject({
      error: expect.stringMatching(/^gone:/),
    });
    expect(await read('["other","g1"]')).toMatchObject({
      error: expect.stringMatching(/^mail_not_connected:/),
    });
    refuse = () => Response.json({}, { status: 500 });
    expect(await read(key)).toEqual({
      status: "error",
      error: "Gmail could not be read: HTTP 500.",
    });
    broken = ["google"];
    expect(await read(key)).toMatchObject({
      error: expect.stringMatching(/^mail_connection_broken:/),
    });
    expect(await read("g1")).toMatchObject({ status: "error" });
  });
});
