import { describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { settled } from "../actor/messaging-client.js";
import { pullFrom } from "../mail-reader.js";
import { PullFailed, PullOverLimit } from "../pull.js";
import { outlookPull } from "./pull.js";

const signal = new AbortController().signal;
const FOLDERS = ["inbox", "sentitems", "deleteditems", "junkemail"];
const message = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  conversationId: "t1",
  parentFolderId: "id-inbox",
  receivedDateTime: "2026-12-20T10:00:00Z",
  subject: "Hello",
  from: { emailAddress: { name: "Ana", address: "Ana@x.io" } },
  toRecipients: [{ emailAddress: { address: "Me@x.io" } }],
  bodyPreview: "preview",
  webLink: "https://outlook.example/1",
  ...over,
});

function pullOf(messages: (query: Record<string, string>) => unknown, status = 200) {
  const request = rs.fn(async (path: string, query: Record<string, string>) => {
    const answer = (data: unknown, code = 200) => ({ status: code, data, headers: {} });
    if (path === "/v1.0/me") return answer({ mail: "Me@x.io" });
    const folder = FOLDERS.find((name) => path === `/v1.0/me/mailFolders/${name}`);
    if (folder) return answer({ id: `id-${folder}` });
    return answer(messages(query), status);
  });
  const pull = outlookPull({
    read: (path, query) => Effect.promise(() => request(path, query as Record<string, string>)),
  });
  return { pull: pullFrom(pull, settled), request };
}

describe("Outlook pull", () => {
  it("names its account as Graph does, in lower case", async () => {
    expect(await pullOf(() => ({})).pull.address(signal)).toBe("me@x.io");
  });

  it("lists received mail with its content, and its place beside it", async () => {
    const { pull, request } = pullOf(() => ({
      value: [
        message("a"),
        message("b", { parentFolderId: "id-projects", inferenceClassification: "other" }),
        message("sent", { parentFolderId: "id-sentitems" }),
        message("deleted", { parentFolderId: "id-deleteditems" }),
        message("draft", { isDraft: true }),
      ],
      "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?$top=2&$skip=2",
    }));
    const page = await pull.list({ since: 1_500, until: 61_000, limit: 2, signal });
    expect(page.refs.map(({ id, state }) => [id, state])).toEqual([
      ["a", []],
      ["b", ["not-in-inbox", "not-focused"]],
    ]);
    expect(page.refs[0]?.item).toEqual({
      id: "a",
      version: "1",
      at: Date.parse("2026-12-20T10:00:00Z"),
      title: "Hello",
      summary: "preview",
      url: "https://outlook.example/1",
      hints: {
        from: "Ana <Ana@x.io>",
        addressedTo: "direct",
        byYou: false,
        thread: "t1",
        labels: [],
      },
    });
    expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
      $filter:
        "receivedDateTime ge 1970-01-01T00:00:01.000Z and receivedDateTime lt 1970-01-01T00:01:01.000Z",
      $orderby: "receivedDateTime desc",
      $top: "2",
    });

    await pull.list({ since: 1_500, until: 61_000, cursor: page.next, signal });
    expect(request.mock.calls.at(-1)?.[1]).toEqual({ $top: "2", $skip: "2" });
    // The address and the folders are read once.
    expect(request).toHaveBeenCalledTimes(7);
  });

  it("searches with Graph's own search, and keeps to the exact time itself", async () => {
    const { pull, request } = pullOf(() => ({
      value: [
        message("late", { receivedDateTime: "2026-12-20T12:00:00Z" }),
        message("sent", { parentFolderId: "id-sentitems" }),
        message("deleted", { parentFolderId: "id-deleteditems" }),
        message("early", { receivedDateTime: "2026-12-20T08:59:59Z" }),
      ],
    }));
    const find = {
      words: 'offer "start date"',
      from: "ana@x.io",
      since: Date.parse("2026-12-20T09:00:00Z"),
      until: Date.parse("2026-12-20T12:00:00Z"),
    };
    const { refs } = await pull.list({ find, limit: 10, signal });
    expect(refs.map(({ id, state }) => [id, state])).toEqual([["sent", ["not-in-inbox", "sent"]]]);
    const query = request.mock.calls.at(-1)?.[1];
    expect(query?.$search).toBe(
      '"(offer \\"start date\\") AND from:(\\"ana@x.io\\") AND received>=2026-12-19 AND received<=2026-12-21"',
    );
    expect(query?.$filter).toBeUndefined();
  });

  it("says when Graph ended a search at its maximum, whatever was left of it", async () => {
    let link: string | undefined = "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=x";
    const { pull, request } = pullOf(() => ({
      value: Array.from({ length: 500 }, (_, n) =>
        message(`m${n}`, { parentFolderId: "id-deleteditems" }),
      ),
      ...(link ? { "@odata.nextLink": link } : {}),
    }));
    const find = { words: "hi" };
    const first = await pull.list({ find, signal });
    expect(first.cutOff).toBeUndefined();
    link = undefined;
    expect(await pull.list({ find, cursor: first.next, signal })).toEqual({
      refs: [],
      cutOff: true,
    });
    expect(request.mock.calls.at(-1)?.[1]).toEqual({ $skiptoken: "x" });
    expect((await pull.list({ find, signal })).cutOff).toBeUndefined();
  });

  it("lists a conversation by its id", async () => {
    const { pull, request } = pullOf(() => ({ value: [message("a")] }));
    await pull.list({ find: { thread: "t'1" }, signal });
    expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
      $filter: "receivedDateTime ge 1970-01-01T00:00:00.000Z and conversationId eq 't''1'",
      $orderby: "receivedDateTime desc",
    });
  });

  it("reads one mail's full text as plain text", async () => {
    const { pull } = pullOf(() =>
      message("a", { body: { contentType: "html", content: "<p>Hi</p><script>x</script>" } }),
    );
    const [mail] = await pull.read(["a+/="], signal, { body: true });
    expect(mail?.item.body?.text.trim()).toBe("Hi");
  });

  it("reads where a mail is now as its state, apart from its content", async () => {
    const read = async (over: Record<string, unknown>) =>
      (await pullOf(() => message("a", over)).pull.read(["a"], signal))[0];
    const mail = await read({});
    expect(mail).toMatchObject({ id: "a", version: "1", state: [] });
    const junk = await read({
      parentFolderId: "id-junkemail",
      inferenceClassification: "other",
    });
    expect(junk?.state).toEqual(["not-in-inbox", "spam", "not-focused"]);
    expect((await read({ parentFolderId: "id-deleteditems" }))?.state).toContain("deleted");
    expect(junk?.item).toEqual(mail?.item);
  });

  it("does not take a mailbox Graph cannot serve for an empty one", async () => {
    const { pull } = pullOf(() => null, 404);
    await expect(pull.list({ since: 0, until: 1, signal })).rejects.toBeInstanceOf(PullFailed);
  });

  it("says when Graph is over its limit", async () => {
    const { pull } = pullOf(() => null, 429);
    await expect(pull.list({ since: 0, until: 1, signal })).rejects.toBeInstanceOf(PullOverLimit);
  });
});
