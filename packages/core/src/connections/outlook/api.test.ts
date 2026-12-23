import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Effect } from "effect";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import { Mailbox, outlookSenderAddress } from "./api.js";
import { OUTLOOK_SUBSCRIPTION_RESOURCE } from "./subscription.js";
import type { MailRead } from "../mail-watch.js";
import { outlookWatch } from "./watch.js";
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

  it("starts a new round when Graph lost the place, also with an empty body", async () => {
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 410 }))
      .mockResolvedValue(
        Response.json({
          value: [],
          "@odata.deltaLink": "https://graph.microsoft.com/v1.0/x?$deltatoken=new",
        }),
      );
    rs.stubGlobal("fetch", fetch);
    const now = Date.now();
    const position = { link: { $deltatoken: "old" }, since: new Date(now).toISOString() };
    const read = mailbox().watch!.read as MailRead;
    for await (const _ of outlookWatch.changes(read, position, now));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0].searchParams.has("$deltatoken")).toBe(false);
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

describe("Outlook watch", () => {
  const GATEWAY = "https://microsoft.gateway.test";
  const MAILBOX_ID = "6f0e4a2b-8c1d-4e5f-9a0b-1c2d3e4f5a6b";
  const STATE = `v1.${MAILBOX_ID}.mac`;
  const NOTIFY = "https://microsoft.gateway.test/microsoft/notify";
  const LIFECYCLE = "https://microsoft.gateway.test/microsoft/lifecycle";
  const GATEWAY_ANSWER = {
    mailboxId: MAILBOX_ID,
    emailAddress: "mei@contoso.com",
    notificationUrl: NOTIFY,
    lifecycleNotificationUrl: LIFECYCLE,
    clientState: STATE,
  };
  const WATCH = {
    gatewayUrl: GATEWAY,
    instanceToken: "instance-jwt",
    deposit: { url: "https://relay.test/h/mailbox.signature", secret: "s".repeat(64) },
  };
  type Route = (init: RequestInit) => Response;

  /** Stands in for the gateway and Graph by `METHOD path`; the last route given wins. */
  function stub(routes: Record<string, Route | Route[]>) {
    const queues = Object.fromEntries(
      Object.entries(routes).map(([key, value]) => [
        key,
        Array.isArray(value) ? [...value] : value,
      ]),
    );
    const fetch = rs.fn(async (url: URL, init: RequestInit = {}) => {
      const key = `${init.method ?? "GET"} ${url.origin === GATEWAY ? "gateway" : ""}${url.pathname}`;
      const route = queues[key];
      if (!route) throw new Error(`unexpected ${key}`);
      return Array.isArray(route) ? (route.shift() as Route)(init) : route(init);
    });
    rs.stubGlobal("fetch", fetch);
    return {
      fetch,
      calls: () =>
        fetch.mock.calls.map(([url, init]) => ({
          key: `${(init as RequestInit)?.method ?? "GET"} ${(url as URL).pathname}`,
          body: (init as RequestInit)?.body ? JSON.parse(String((init as RequestInit).body)) : null,
        })),
    };
  }
  const gateway: Route = () => Response.json(GATEWAY_ANSWER);
  const created: Route = () => Response.json({ id: "sub-new" }, { status: 201 });

  it("asks the gateway with the connection's token, then makes the inbox's subscription", async () => {
    const { fetch, calls } = stub({
      "POST gateway/v1/watch": gateway,
      "POST /v1.0/subscriptions": created,
    });
    const before = Date.now();
    const result = (await mailbox().watch!.start(WATCH)) as Record<string, unknown>;
    expect(result).toMatchObject({
      ok: true,
      mailboxId: MAILBOX_ID,
      emailAddress: "mei@contoso.com",
      subscriptionId: "sub-new",
      clientState: STATE,
    });
    const [gatewayCall, subscription] = calls();
    expect(gatewayCall.body).toEqual({
      depositUrl: WATCH.deposit.url,
      depositSecret: WATCH.deposit.secret,
      userToken: "test-token",
    });
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get("authorization")).toBe(
      "Bearer instance-jwt",
    );
    expect(subscription.body).toMatchObject({
      changeType: "created",
      resource: OUTLOOK_SUBSCRIPTION_RESOURCE,
      notificationUrl: NOTIFY,
      lifecycleNotificationUrl: LIFECYCLE,
      clientState: STATE,
    });
    const expires = Date.parse(subscription.body.expirationDateTime);
    expect(expires - before).toBeGreaterThanOrEqual(3 * 24 * 60 * 60_000 - 1000);
    expect(expires - before).toBeLessThan(7 * 24 * 60 * 60_000);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get("authorization")).toBe(
      "Bearer test-token",
    );
  });

  it("only asks the gateway on a dry run", async () => {
    const { calls } = stub({ "POST gateway/v1/watch": gateway });
    const result = await mailbox().watch!.start({
      gatewayUrl: GATEWAY,
      instanceToken: "instance-jwt",
    });
    expect(result).toEqual({ ok: true, mailboxId: MAILBOX_ID, emailAddress: "mei@contoso.com" });
    expect(calls()).toHaveLength(1);
    expect(calls()[0].body).toEqual({ userToken: "test-token", dryRun: true });
  });

  it("renews the kept subscription, and makes it again when Graph no longer has it", async () => {
    let { calls } = stub({
      "POST gateway/v1/watch": gateway,
      "PATCH /v1.0/subscriptions/sub-1": () => Response.json({ id: "sub-1" }),
    });
    const kept = {
      ...WATCH,
      kept: { subscriptionId: "sub-1", clientState: STATE, notificationUrl: NOTIFY },
    };
    expect(await mailbox().watch!.start(kept)).toMatchObject({
      subscriptionId: "sub-1",
    });
    expect(calls().map((c) => c.key)).toEqual([
      "POST /v1/watch",
      "PATCH /v1.0/subscriptions/sub-1",
    ]);
    expect(Object.keys(calls()[1].body)).toEqual(["expirationDateTime"]);

    ({ calls } = stub({
      "POST gateway/v1/watch": gateway,
      "PATCH /v1.0/subscriptions/sub-1": () => Response.json({}, { status: 404 }),
      "POST /v1.0/subscriptions": created,
    }));
    expect(await mailbox().watch!.start(kept)).toMatchObject({
      subscriptionId: "sub-new",
    });
  });

  it("makes the subscription again when the gateway's clientState or URL changed", async () => {
    for (const changed of [
      { clientState: "v1.old.mac", notificationUrl: NOTIFY },
      { clientState: STATE, notificationUrl: `${NOTIFY}?key=old` },
    ]) {
      const { calls } = stub({
        "POST gateway/v1/watch": gateway,
        "DELETE /v1.0/subscriptions/sub-1": () => new Response(null, { status: 204 }),
        "POST /v1.0/subscriptions": created,
      });
      const kept = { ...WATCH, kept: { subscriptionId: "sub-1", ...changed } };
      expect(await mailbox().watch!.start(kept)).toMatchObject({
        subscriptionId: "sub-new",
        notificationUrl: NOTIFY,
      });
      expect(calls().map((c) => c.key)).toEqual([
        "POST /v1/watch",
        "DELETE /v1.0/subscriptions/sub-1",
        "POST /v1.0/subscriptions",
      ]);
    }
  });

  it("renews the subscription another Rome on the mailbox made, which Graph answers with 409", async () => {
    const { calls } = stub({
      "POST gateway/v1/watch": gateway,
      "POST /v1.0/subscriptions": () => Response.json({}, { status: 409 }),
      "GET /v1.0/subscriptions": () =>
        Response.json({
          value: [
            { id: "other", resource: "me/events", changeType: "created", notificationUrl: NOTIFY },
            {
              id: "shared",
              resource: "Users/x/mailFolders('Inbox')/messages",
              changeType: "created",
              notificationUrl: NOTIFY,
              clientState: null,
            },
          ],
        }),
      "PATCH /v1.0/subscriptions/shared": () => Response.json({ id: "shared" }),
    });
    expect(await mailbox().watch!.start(WATCH)).toMatchObject({
      subscriptionId: "shared",
    });
    expect(
      calls()
        .map((c) => c.key)
        .at(-1),
    ).toBe("PATCH /v1.0/subscriptions/shared");
  });

  it("replaces a subscription on the inbox that posts elsewhere, such as to a URL of the gateway's former key", async () => {
    const { calls } = stub({
      "POST gateway/v1/watch": gateway,
      "POST /v1.0/subscriptions": [() => Response.json({}, { status: 409 }), created],
      "GET /v1.0/subscriptions": () =>
        Response.json({
          value: [
            {
              id: "stale",
              resource: OUTLOOK_SUBSCRIPTION_RESOURCE,
              changeType: "created",
              notificationUrl: `${NOTIFY}?key=former`,
              clientState: null,
            },
          ],
        }),
      "DELETE /v1.0/subscriptions/stale": () => new Response(null, { status: 204 }),
    });
    expect(await mailbox().watch!.start(WATCH)).toMatchObject({
      subscriptionId: "sub-new",
    });
    expect(calls().map((c) => c.key)).toEqual([
      "POST /v1/watch",
      "POST /v1.0/subscriptions",
      "GET /v1.0/subscriptions",
      "DELETE /v1.0/subscriptions/stale",
      "POST /v1.0/subscriptions",
    ]);
  });

  it("answers the gateway's or Graph's refusal as it came", async () => {
    stub({
      "POST gateway/v1/watch": () => Response.json({ error: "bad_user_token" }, { status: 401 }),
    });
    expect(await mailbox().watch!.start(WATCH)).toEqual({
      ok: false,
      status: 401,
      body: { error: "bad_user_token" },
    });
    stub({
      "POST gateway/v1/watch": gateway,
      "POST /v1.0/subscriptions": () =>
        Response.json({ error: { code: "ExtensionError" } }, { status: 400 }),
    });
    expect(await mailbox().watch!.start(WATCH)).toEqual({
      ok: false,
      status: 400,
      body: { error: "graph_subscription_refused", graph: { error: { code: "ExtensionError" } } },
    });
  });
});
