import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import { Mailbox, outlookSenderAddress } from "./api.js";
import { OUTLOOK_SUBSCRIPTION_RESOURCE } from "./subscription.js";
import { acting } from "../test-fixtures.js";

const message = {
  from: "Guardian@Example.com",
  to: ["recipient@example.com"],
  subject: "Re: Hello 世界",
  body: "Exact body\nBcc: not-a-header@example.com",
};
/** An open mailbox, as Rome calls it. */
const mailbox = () =>
  acting(
    oauthDescriptor("microsoft").adapter!.createClient(
      "https://graph.microsoft.com",
      {
        material: { accessToken: "test-token" },
        expiresAt: "never",
      },
      "c1",
    ),
  );
const read = (args: Record<string, unknown>) => mailbox().callTool!("read", args);
const send = (args: Record<string, unknown>) => mailbox().callTool!("send", args);
afterEach(() => {
  rs.unstubAllGlobals();
});

describe("Outlook API boundary", () => {
  it("requests stable message ids for lists, detail and every delta page", async () => {
    const fetch = rs.fn(async (_url: URL, _init?: RequestInit) => Response.json({ value: [] }));
    rs.stubGlobal("fetch", fetch);
    for (const path of [
      "/v1.0/me/messages",
      "/v1.0/me/messages/stable",
      "/v1.0/me/mailFolders/inbox/messages/delta",
    ]) {
      await read({ path });
    }
    for (const [, init] of fetch.mock.calls)
      expect(new Headers(init?.headers).get("prefer")).toBe('IdType="ImmutableId"');
  });

  it("reads a message whose id has + or /, percent-encoded as one path segment", async () => {
    const fetch = rs.fn(async (_url: URL, _init?: RequestInit) => Response.json({ id: "x" }));
    rs.stubGlobal("fetch", fetch);
    await read({ path: `/v1.0/me/messages/${encodeURIComponent("AAMk+a/b=")}` });
    expect(fetch.mock.calls[0][0].pathname).toBe("/v1.0/me/messages/AAMk%2Ba%2Fb%3D");
    for (const path of [
      "/v1.0/me/messages/..%2Fdrive",
      "/v1.0/me/messages/%2e%2e",
      "/v1.0/me/messages/a%2Gb",
    ]) {
      expect(await read({ path })).toMatchObject({ isError: true });
    }
  });

  it("allows only enumerated Graph reads and safely encodes query values", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ value: [] }));
    rs.stubGlobal("fetch", fetch);
    await read({
      path: "/v1.0/me/mailFolders/inbox/messages",
      query: { $search: '"invoice"&access_token=evil', $top: 5 },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url.origin).toBe("https://graph.microsoft.com");
    expect(url.searchParams.get("$search")).toBe('"invoice"&access_token=evil');
    expect(url.searchParams.has("access_token")).toBe(false);
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(Object.fromEntries(init.headers)).toMatchObject({
      authorization: "Bearer test-token",
      consistencylevel: "eventual",
      prefer: 'IdType="ImmutableId"',
    });
  });

  it("rejects mutations, attachments, MIME, other Graph APIs and arbitrary inputs before fetch", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    for (const path of [
      "/v1.0/me/sendMail",
      "/v1.0/me/messages/abc/reply",
      "/v1.0/me/messages/abc/move",
      "/v1.0/me/messages/abc/attachments",
      "/v1.0/me/messages/abc/$value",
      "/v1.0/me/messages/../drive",
      "/v1.0/me/messages%2fsend",
      "/v1.0/me/drive/root/children",
      "/v1.0/users/someone@example.com/messages",
      "/beta/me/messages",
      "//evil.com",
    ]) {
      expect(await read({ path })).toMatchObject({ isError: true });
    }
    for (const extra of [
      { method: "DELETE" },
      { body: {} },
      { headers: { "X-HTTP-Method-Override": "DELETE" } },
      { host: "evil.example.com" },
      { query: { $expand: "attachments" } },
      { query: { access_token: "evil" } },
    ]) {
      expect(await read({ path: "/v1.0/me/messages", ...extra })).toMatchObject({ isError: true });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends only the approved plain-text fields after confirming the sender", async () => {
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(
        Response.json({ mail: null, userPrincipalName: "guardian@example.com" }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 202 }));
    rs.stubGlobal("fetch", fetch);
    expect(await send(message)).toMatchObject({ structuredContent: { status: 202, data: null } });
    const [url, init] = fetch.mock.calls[1];
    expect(url.pathname).toBe("/v1.0/me/sendMail");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      message: {
        subject: message.subject,
        body: { contentType: "Text", content: message.body },
        toRecipients: [{ emailAddress: { address: "recipient@example.com" } }],
      },
      saveToSentItems: true,
    });
  });

  it("sends nothing when the mailbox has another address than the approved card", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ mail: "someone-else@example.com" }));
    rs.stubGlobal("fetch", fetch);
    const refused = await send(message);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toMatch(/someone-else@example.com.*Nothing was sent/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the card shows the sign-in name and mail goes out under another", async () => {
    const fetch = rs.fn(async () =>
      Response.json({ mail: "new@example.com", userPrincipalName: "guardian@example.com" }),
    );
    rs.stubGlobal("fetch", fetch);
    expect(await send(message)).toMatchObject({ isError: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("asks Graph only for the known options, also when the mail list asks", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    for (const query of [{ $expand: "attachments" }, { "": "x", $expand: "attachments" }]) {
      const asked = new Mailbox("https://graph.microsoft.com", "token").read(
        "/v1.0/me/messages",
        query,
      );
      expect(await Effect.runPromise(Effect.flip(asked))).toMatchObject({ _tag: "NotSent" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses hidden recipients, header injection and extra fields", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    for (const input of [
      { ...message, from: undefined },
      { ...message, connectionId: "microsoft-1" },
      { ...message, cc: ["hidden@example.com"] },
      { ...message, to: ["a@example.com, hidden@example.com"] },
      { ...message, subject: "Hi\r\nBcc: hidden@example.com" },
      { ...message, replyToMessageId: "abc" },
    ]) {
      expect(await send(input)).toMatchObject({ isError: true });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads the sender from mail, else the user principal name", () => {
    expect(outlookSenderAddress({ mail: "A@Example.com", userPrincipalName: "b@x.com" })).toBe(
      "a@example.com",
    );
    expect(outlookSenderAddress({ mail: null, userPrincipalName: "B@x.com" })).toBe("b@x.com");
    expect(outlookSenderAddress({})).toBeNull();
  });

  it("ends a read that waits for its answer when the mailbox closes", async () => {
    const connected = mailbox();
    rs.stubGlobal("fetch", (_url: unknown, init: RequestInit) => {
      queueMicrotask(() => connected.stop!());
      return new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    });
    await expect(connected.callTool!("read", { path: "/v1.0/me/messages" })).rejects.toMatchObject({
      name: "NoAnswer",
    });
  });

  it("surfaces a refused token so the connection can renew", async () => {
    rs.stubGlobal("fetch", rs.fn().mockResolvedValue(Response.json({}, { status: 401 })));
    await expect(read({ path: "/v1.0/me" })).rejects.toMatchObject({ name: "CredentialRejected" });
  });

  it("reads an inbox's message delta, round by round", async () => {
    const fetch = rs.fn(async (_url: URL, _init?: RequestInit) => Response.json({ value: [] }));
    rs.stubGlobal("fetch", fetch);
    for (const query of [
      {
        changeType: "created",
        $select: "id,receivedDateTime",
        $filter: "receivedDateTime ge 2026-12-15T00:00:00Z",
      },
      { $deltatoken: "abc" },
      { $skiptoken: "def" },
    ]) {
      await read({ path: "/v1.0/me/mailFolders/inbox/messages/delta", query });
    }
    const urls = fetch.mock.calls.map(([url]) => url);
    expect(urls[0].pathname).toBe("/v1.0/me/mailFolders/inbox/messages/delta");
    expect(urls[0].searchParams.get("changeType")).toBe("created");
    expect(urls[1].searchParams.get("$deltatoken")).toBe("abc");
    expect(urls[2].searchParams.get("$skiptoken")).toBe("def");
  });
});
