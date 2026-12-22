import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { createGmailActor, gmailSendSchema } from "./api.js";
import { acting } from "../test-fixtures.js";

const message = {
  connectionId: "google-1",
  from: "guardian@example.com",
  to: ["recipient@example.com"],
  subject: "Re: Hello 世界\u2028\u2029",
  body: "Exact body\nBcc: not-a-header@example.com",
  inReplyTo: "<original@example.com>",
};
const actor = () =>
  acting(
    createGmailActor(
      { material: { accessToken: "test-token" }, expiresAt: "never" },
      { connectionId: "gmail" },
    ),
  );
afterEach(() => {
  rs.unstubAllGlobals();
});

describe("Gmail API boundary", () => {
  it("allows only enumerated reads and safely encodes query values", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ messages: [] }));
    rs.stubGlobal("fetch", fetch);
    await actor().invoke({
      operation: "read",
      input: {
        path: "/gmail/v1/users/me/messages",
        query: { q: "from:a@example.com&access_token=evil" },
      },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url.searchParams.get("q")).toBe("from:a@example.com&access_token=evil");
    expect(url.searchParams.has("access_token")).toBe(false);
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { Authorization: "Bearer test-token" },
    });
  });

  it("rejects mutations, path tricks, uploads, settings, arbitrary headers and credential query parameters before fetch", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    for (const path of [
      "/gmail/v1/users/me/messages/a/trash",
      "/gmail/v1/users/me/messages/send",
      "/gmail/v1/users/me/messages/../profile",
      "/upload/gmail/v1/users/me/messages/send",
      "/gmail/v1/users/me/settings",
      "/gmail/v1/users/me/messages%2fsend",
      "/gmail/v1/users/me/profile?alt=media",
      "//evil.com",
    ]) {
      await expect(actor().invoke({ operation: "read", input: { path } })).rejects.toThrow();
    }
    for (const extra of [
      { method: "POST" },
      { body: {} },
      { headers: { "X-HTTP-Method-Override": "DELETE" } },
      { host: "storage.googleapis.com" },
      { query: { access_token: "evil" } },
    ]) {
      await expect(
        actor().invoke({
          operation: "read",
          input: { path: "/gmail/v1/users/me/profile", ...extra },
        }),
      ).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(
      actor()
        .operations()
        .map((operation) => operation.name),
    ).toEqual(["read", "download", "send", "watch"]);
    expect(
      actor()
        .operations()
        .every((operation) => operation.appAccess === undefined),
    ).toBe(true);
  });

  it("sends a list value as one repeated parameter per value, only for Gmail's repeated options", async () => {
    const fetch = rs.fn().mockImplementation(async () => Response.json({ id: "m1" }));
    rs.stubGlobal("fetch", fetch);
    await actor().invoke({
      operation: "read",
      input: {
        path: "/gmail/v1/users/me/messages/m1",
        query: { format: "metadata", metadataHeaders: ["From", "Subject", "Date"] },
      },
    });
    await actor().invoke({
      operation: "read",
      input: {
        path: "/gmail/v1/users/me/history",
        query: {
          startHistoryId: "10",
          historyTypes: ["messageAdded", "labelAdded"],
          labelIds: ["INBOX"],
        },
      },
    });
    const [message] = fetch.mock.calls[0];
    expect(message.searchParams.getAll("metadataHeaders")).toEqual(["From", "Subject", "Date"]);
    expect(message.searchParams.get("format")).toBe("metadata");
    const [history] = fetch.mock.calls[1];
    expect(history.searchParams.getAll("historyTypes")).toEqual(["messageAdded", "labelAdded"]);
    expect(history.searchParams.getAll("labelIds")).toEqual(["INBOX"]);
    for (const query of [
      { format: ["metadata", "full"] },
      { q: ["a", "b"] },
      { metadataHeaders: [1, 2] },
      { metadataHeaders: [{ name: "From" }] },
    ]) {
      await expect(
        actor().invoke({
          operation: "read",
          input: { path: "/gmail/v1/users/me/messages/m1", query },
        }),
      ).rejects.toThrow();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reads history from a history id, and still nothing outside the enumerated paths", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ historyId: "12" }));
    rs.stubGlobal("fetch", fetch);
    await actor().invoke({
      operation: "read",
      input: {
        path: "/gmail/v1/users/me/history",
        query: { startHistoryId: "10", historyTypes: "messageAdded", labelId: "INBOX" },
      },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url.pathname).toBe("/gmail/v1/users/me/history");
    expect(url.searchParams.get("startHistoryId")).toBe("10");
    expect(init.method).toBe("GET");
    for (const path of ["/gmail/v1/users/me/history/1", "/gmail/v1/users/me/watch"]) {
      await expect(actor().invoke({ operation: "read", input: { path } })).rejects.toThrow();
    }
  });

  it("watches through the gateway with the connection's token, then asks Gmail to announce the inbox", async () => {
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(
        Response.json({ emailAddress: "mei@example.com", topicName: "projects/p/topics/gmail" }),
      )
      .mockResolvedValueOnce(Response.json({ historyId: "4321", expiration: "1765900000000" }));
    rs.stubGlobal("fetch", fetch);
    const result = await actor().invoke({
      operation: "watch",
      input: {
        gatewayUrl: "https://google.gateway.test",
        instanceToken: "instance-jwt",
        depositUrl: "https://relay.test/h/mailbox.signature",
        depositSecret: "s".repeat(64),
      },
    });
    expect(result).toEqual({
      ok: true,
      emailAddress: "mei@example.com",
      topicName: "projects/p/topics/gmail",
      historyId: "4321",
      expiration: "1765900000000",
    });
    const [gatewayUrl, gateway] = fetch.mock.calls[0];
    expect(String(gatewayUrl)).toBe("https://google.gateway.test/v1/watch");
    expect(gateway.headers.Authorization).toBe("Bearer instance-jwt");
    expect(JSON.parse(gateway.body)).toEqual({
      depositUrl: "https://relay.test/h/mailbox.signature",
      depositSecret: "s".repeat(64),
      userToken: "test-token",
    });
    const [watchUrl, watch] = fetch.mock.calls[1];
    expect(watchUrl.href).toBe("https://gmail.googleapis.com/gmail/v1/users/me/watch");
    expect(watch.method).toBe("POST");
    expect(watch.headers.Authorization).toBe("Bearer test-token");
    expect(JSON.parse(watch.body)).toEqual({
      topicName: "projects/p/topics/gmail",
      labelIds: ["INBOX"],
      labelFilterBehavior: "include",
    });
  });

  it("only asks the gateway on a dry run, and passes its refusal on", async () => {
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(
        Response.json({ emailAddress: "mei@example.com", topicName: "projects/p/topics/gmail" }),
      )
      .mockResolvedValueOnce(Response.json({ error: "gateway_unconfigured" }, { status: 503 }));
    rs.stubGlobal("fetch", fetch);
    const input = {
      gatewayUrl: "https://google.gateway.test",
      instanceToken: "instance-jwt",
      dryRun: true,
    };
    await expect(actor().invoke({ operation: "watch", input })).resolves.toEqual({
      ok: true,
      emailAddress: "mei@example.com",
      topicName: "projects/p/topics/gmail",
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      userToken: "test-token",
      dryRun: true,
    });
    await expect(actor().invoke({ operation: "watch", input })).resolves.toEqual({
      ok: false,
      status: 503,
      body: { error: "gateway_unconfigured" },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("says when Gmail refuses the watch the gateway allowed", async () => {
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(
        Response.json({ emailAddress: "mei@example.com", topicName: "projects/p/topics/gmail" }),
      )
      .mockResolvedValueOnce(Response.json({ error: { code: 403 } }, { status: 403 }));
    rs.stubGlobal("fetch", fetch);
    const result = await actor().invoke({
      operation: "watch",
      input: {
        gatewayUrl: "https://google.gateway.test",
        instanceToken: "instance-jwt",
        depositUrl: "https://relay.test/h/mailbox.signature",
        depositSecret: "s".repeat(64),
      },
    });
    expect(result).toMatchObject({
      ok: false,
      status: 403,
      body: { error: "gmail_watch_refused" },
    });
  });

  it("sends only generated MIME to the one send endpoint, with the approved sender", async () => {
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(Response.json({ emailAddress: message.from }))
      .mockResolvedValueOnce(Response.json({ id: "sent-1" }));
    rs.stubGlobal("fetch", fetch);
    await actor().invoke({ operation: "send", input: message });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[1];
    expect(url.href).toBe("https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ raw: expect.any(String) });
    const raw = Buffer.from(JSON.parse(init.body).raw, "base64url").toString("utf8");
    const [headers, body] = raw.split("\r\n\r\n");
    expect(headers).toContain(`From: ${message.from}`);
    expect(headers).toContain(`To: ${message.to[0]}`);
    expect(headers).not.toContain("Bcc:");
    expect(Buffer.from(body, "base64").toString()).toBe(message.body);
    expect(
      [...headers.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
        .map((part) => Buffer.from(part[1], "base64").toString())
        .join(""),
    ).toBe(message.subject);
  });

  it("keeps an approved send in its Gmail thread and lets an already-dispatched POST finish across renewal", async () => {
    const connected = actor();
    const fetch = rs
      .fn()
      .mockResolvedValueOnce(Response.json({ emailAddress: message.from }))
      .mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
        connected.stop!();
        expect(init!.signal!.aborted).toBe(false);
        expect(JSON.parse(init!.body as string).threadId).toBe("thread_1");
        return Response.json({ id: "sent-1" });
      });
    rs.stubGlobal("fetch", fetch);
    await expect(
      connected.invoke({ operation: "send", input: { ...message, threadId: "thread_1" } }),
    ).resolves.toMatchObject({ status: 200 });
  });

  it("rejects a changed sender, unknown operations, and MIME/header injection", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({ emailAddress: "other@example.com" }));
    rs.stubGlobal("fetch", fetch);
    await expect(actor().invoke({ operation: "send", input: message })).rejects.toThrow(/From/);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(actor().invoke({ operation: "delete", input: {} })).rejects.toThrow();
    for (const extra of [
      { from: "a@example.com\r\nBcc: hidden@example.com" },
      { subject: "ok\r\nBcc: hidden@example.com" },
      { inReplyTo: "<x>\r\nBcc: hidden" },
      { raw: "unapproved MIME" },
      { bcc: "hidden@example.com" },
    ]) {
      expect(gmailSendSchema.safeParse({ ...message, ...extra }).success).toBe(false);
    }
  });

  it("does not follow redirects and signals rejected credentials without retrying a send", async () => {
    const fetch = rs.fn().mockResolvedValue(Response.json({}, { status: 401 }));
    rs.stubGlobal("fetch", fetch);
    await expect(
      actor().invoke({ operation: "read", input: { path: "/gmail/v1/users/me/profile" } }),
    ).rejects.toMatchObject({ name: "CredentialRejected" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops an old credential epoch from sending after a refresh or disconnect", async () => {
    const fetch = rs.fn();
    rs.stubGlobal("fetch", fetch);
    const old = actor();
    old.stop!();
    await expect(old.invoke({ operation: "send", input: message })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
