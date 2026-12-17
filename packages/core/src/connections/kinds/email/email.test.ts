import { createHmac } from "node:crypto";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { ChannelMessage, ChatId } from "@rome-os/app-runtime";
import { EmailAdapter, type EmailInboxCoordinates } from "./email.js";
import type {
  MailProvider,
  RomeMailEvent,
  RomeMailMessage,
  SendMailInput,
  SendMailResult,
} from "./rome-cloud-mail.js";
import { MailProviderError } from "./rome-cloud-mail.js";
import type { SettingsRepository } from "../../../db/repositories/settings.js";

const INBOUND_SECRET = "test-inbound-secret";
const GUARDIAN = "guardian@example.com";

function makeProvider(overrides: Partial<MailProvider> = {}): MailProvider & {
  sent: SendMailInput[];
} {
  const sent: SendMailInput[] = [];
  return {
    sent,
    provision: rs.fn(async () => ({
      address: "slug@mail.romeos.cc",
      inboundSecret: INBOUND_SECRET,
    })),
    send: rs.fn(async (input: SendMailInput): Promise<SendMailResult> => {
      sent.push(input);
      return { messageId: "m_out", threadId: "t_out" };
    }),
    getMessage: rs.fn(
      async (messageId: string): Promise<RomeMailMessage> => ({
        id: messageId,
        threadId: "t1",
        receivedAt: new Date(0).toISOString(),
        body: { markdown: "hello from the full body" },
        attachments: [],
        hasAttachment: false,
        provider: "agentmail",
        providerMessageId: messageId,
        mailboxAddress: "slug@mail.romeos.cc",
        direction: "inbound",
        authentication: { authenticated: true, spam: false, blocked: false },
        labels: [],
      }),
    ),
    getAttachment: rs.fn(async () => ({
      downloadUrl: "https://example.com/x",
      expiresAt: new Date(0).toISOString(),
      size: 0,
    })),
    listMessages: rs.fn(async () => ({ messages: [], nextPageToken: undefined })),
    ...overrides,
  };
}

function makeAdapter(
  provider: MailProvider,
  config?: Partial<EmailInboxCoordinates>,
): EmailAdapter {
  return new EmailAdapter({
    provider,
    settingsRepo: {} as unknown as SettingsRepository,
    // The adapter runs on the provisioned coordinates (the `inbox` grant
    // material); guardianEmail is durable settings config, sourced in start().
    config: {
      address: "slug@mail.romeos.cc",
      inboundSecret: INBOUND_SECRET,
      ...config,
    },
  });
}

function buildEvent(overrides: Partial<RomeMailEvent> = {}): RomeMailEvent {
  return {
    type: "message.received",
    provider: "agentmail",
    mailboxAddress: "slug@mail.romeos.cc",
    id: "evt_1",
    providerMessageId: "msg_1",
    threadId: "t1",
    from: [{ name: "Guardian", email: GUARDIAN }],
    to: [{ email: "slug@mail.romeos.cc" }],
    subject: "Hi",
    preview: "preview text",
    receivedAt: new Date(0).toISOString(),
    hasAttachment: false,
    attachments: [],
    authentication: { authenticated: true, spam: false, blocked: false },
    labels: ["received", "unread"],
    ...overrides,
  };
}

function sign(rawBody: string): string {
  return createHmac("sha256", INBOUND_SECRET).update(rawBody).digest("hex");
}

describe("EmailAdapter.ingestInbound", () => {
  it("dispatches an authenticated guardian email on the trusted identity", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    const raw = JSON.stringify(buildEvent());
    const result = await adapter.ingestInbound(raw, sign(raw));

    expect(result.status).toBe("dispatched");
    expect(received).toEqual([
      {
        channel: "email",
        direction: "inbound",
        messageId: "msg_1",
        chatId: "t1",
        senderId: GUARDIAN,
        senderDisplayName: "Guardian",
        text: "hello from the full body",
        attachments: [],
        timestamp: new Date(0),
        thread: { kind: "dm", name: "Hi" },
        raw: buildEvent(),
      },
    ]);
  });

  it("rejects a deposit with a bad HMAC and never dispatches", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    const raw = JSON.stringify(buildEvent());
    const result = await adapter.ingestInbound(raw, "deadbeef");

    expect(result.status).toBe("rejected");
    expect(received).toHaveLength(0);
    expect(provider.getMessage).not.toHaveBeenCalled();
  });

  it("routes a spoofed guardian (From matches but unauthenticated) as untrusted", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    const event = buildEvent({
      authentication: { authenticated: false, spam: false, blocked: false },
      labels: ["received", "unread", "unauthenticated"],
    });
    const raw = JSON.stringify(event);
    const result = await adapter.ingestInbound(raw, sign(raw));

    expect(result.status).toBe("dispatched");
    expect(received).toHaveLength(1);
    // Namespaced so it can never match the preset guardian channel mapping.
    expect(received[0].senderId).toBe(`unauthenticated:${GUARDIAN}`);
  });

  it("dispatches an unknown authenticated sender under their own address", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    const event = buildEvent({ from: [{ email: "stranger@elsewhere.com" }] });
    const raw = JSON.stringify(event);
    const result = await adapter.ingestInbound(raw, sign(raw));

    expect(result.status).toBe("dispatched");
    expect(received[0].senderId).toBe("stranger@elsewhere.com");
  });

  it("namespaces a non-guardian sender that fails authentication so it can't match a member's account", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    // A spoofed From for a non-guardian's account, such as a member's.
    // Without the namespace the raw address would resolve to that person and
    // pass the boundary check.
    const event = buildEvent({
      from: [{ email: "contact@elsewhere.com" }],
      authentication: { authenticated: false, spam: false, blocked: false },
      labels: ["received", "unread", "unauthenticated"],
    });
    const raw = JSON.stringify(event);
    const result = await adapter.ingestInbound(raw, sign(raw));

    expect(result.status).toBe("dispatched");
    expect(received[0].senderId).toBe("unauthenticated:contact@elsewhere.com");
  });

  it("dedupes an at-least-once redelivery of the same providerMessageId", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    // Same deposit delivered twice (relay redelivers an un-acked seq after a
    // reconnect). The second must be skipped, not re-dispatched to the agent.
    const raw = JSON.stringify(buildEvent());
    const first = await adapter.ingestInbound(raw, sign(raw));
    const second = await adapter.ingestInbound(raw, sign(raw));

    expect(first.status).toBe("dispatched");
    expect(second).toEqual({ status: "skipped", reason: "duplicate" });
    expect(received).toHaveLength(1);
    // The duplicate is dropped before the body pull, so no second provider hit.
    expect(provider.getMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects a signed body that is no mail event, before asking the provider", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });
    const notJson = ["not json", "{"];
    for (const raw of notJson) {
      expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({
        status: "rejected",
        reason: "invalid_json",
      });
    }

    const bodies = [
      "{}",
      "null",
      JSON.stringify({ ...buildEvent(), threadId: "" }),
      JSON.stringify({ ...buildEvent(), attachments: {} }),
      JSON.stringify({ ...buildEvent(), providerMessageId: "", id: "" }),
      JSON.stringify({ ...buildEvent(), providerMessageId: 7 }),
      JSON.stringify({ ...buildEvent(), attachments: [null] }),
      JSON.stringify({ ...buildEvent(), from: { email: GUARDIAN } }),
      JSON.stringify({ ...buildEvent(), receivedAt: 0 }),
      // An event id is no provider message id: the body pull needs the latter.
      JSON.stringify({ ...buildEvent(), providerMessageId: undefined }),
      // A verdict whose flags are not booleans can never make a sender trusted.
      JSON.stringify({ ...buildEvent(), authentication: { authenticated: true, blocked: 0 } }),
      JSON.stringify({ ...buildEvent(), authentication: undefined }),
    ];

    for (const raw of bodies) {
      expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({
        status: "rejected",
        reason: "not_mail_event",
      });
    }
    expect(received).toHaveLength(0);
    expect(provider.getMessage).not.toHaveBeenCalled();
  });

  it("rejects mail with no sender address, and still takes the same mail with one", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });
    const senderless = [
      buildEvent({ from: undefined }),
      buildEvent({ from: [] }),
      // Rome Cloud parses `Name < >` into an email of spaces inside brackets.
      buildEvent({ from: [{ email: "Name < >" }] }),
      // Empty brackets hold no address either.
      buildEvent({ from: [{ email: "Name <>" }] }),
      buildEvent({ from: [{ email: "<>" }] }),
      // A bare display name holds no address.
      buildEvent({ from: [{ email: "John Doe" }] }),
      buildEvent({ from: [{ name: "John Doe", email: "" }] }),
      // An @ with no local part or no domain names no mailbox.
      buildEvent({ from: [{ email: "user@" }] }),
      buildEvent({ from: [{ email: "@host" }] }),
      buildEvent({ from: [{ email: "<@>" }] }),
      // A stray delimiter is no mailbox.
      buildEvent({ from: [{ email: "name@>" }] }),
    ];
    const malformed = [
      // A first entry without a usable email names no sender.
      { ...buildEvent(), from: [{}] },
      { ...buildEvent(), from: [{ name: "Guardian" }] },
      { ...buildEvent(), from: [{ email: " " }] },
      { ...buildEvent(), from: [{ email: 42 }] },
      { ...buildEvent(), from: [null] },
    ];

    for (const event of [...senderless, ...malformed]) {
      const raw = JSON.stringify(event);
      expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({
        status: "rejected",
        reason: "no_sender",
      });
    }
    expect(received).toHaveLength(0);
    expect(provider.getMessage).not.toHaveBeenCalled();

    // A refused deposit is not recorded as seen, so a corrected one with the
    // same provider message id is no duplicate.
    const raw = JSON.stringify(buildEvent());
    expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({ status: "dispatched" });
    expect(received).toHaveLength(1);
    expect(received[0].senderId).toBe(GUARDIAN);
  });

  it("takes mail whose first sender is fine though a later From entry is not", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });
    const raw = JSON.stringify({
      ...buildEvent(),
      from: [{ name: "Guardian", email: GUARDIAN }, { email: 42 }],
    });

    expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({ status: "dispatched" });
    expect(received.map((m) => m.senderId)).toEqual([GUARDIAN]);
  });

  it("dates mail whose receivedAt is empty or no date when it arrives", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    const before = Date.now();
    for (const [i, receivedAt] of ["", "yesterday"].entries()) {
      const raw = JSON.stringify({ ...buildEvent({ providerMessageId: `msg_${i}` }), receivedAt });
      expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({ status: "dispatched" });
    }

    expect(received).toHaveLength(2);
    for (const message of received) {
      expect(message.timestamp.getTime()).toBeGreaterThanOrEqual(before);
    }
  });

  it("reads an optional field sent as null as absent", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    const raws: unknown[] = [];
    adapter.onInbound(async (m) => {
      raws.push(m.raw);
      received.push(channelMessageOf(m, "email"));
    });
    const raw = JSON.stringify({
      ...buildEvent(),
      subject: null,
      preview: null,
      receivedAt: null,
      from: [{ email: GUARDIAN, name: null }],
      attachments: [
        { blobId: "b1", type: "text/plain", name: null, cid: null, disposition: null },
        // A part with no blob or type cannot be downloaded, so only it is skipped.
        { blobId: null, type: null },
      ],
    });

    const before = Date.now();
    const result = await adapter.ingestInbound(raw, sign(raw));

    expect(result.status).toBe("dispatched");
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      senderDisplayName: GUARDIAN,
      text: "hello from the full body",
      thread: { kind: "dm" },
      attachments: [{ type: "document", mimeType: "text/plain" }],
    });
    expect(received[0].thread).not.toHaveProperty("name");
    expect(received[0].timestamp.getTime()).toBeGreaterThanOrEqual(before);
    // `raw` keeps the nulls Rome Cloud sent.
    expect(raws).toEqual([JSON.parse(raw)]);
  });

  it("takes mail whose lists and unread fields are null", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    adapter.onInbound(async () => {});
    const raw = JSON.stringify({
      ...buildEvent(),
      id: null,
      provider: null,
      mailboxAddress: null,
      to: null,
      cc: null,
      sentAt: null,
      hasAttachment: null,
      attachments: null,
      labels: null,
    });

    expect(await adapter.ingestInbound(raw, sign(raw))).toEqual({ status: "dispatched" });

    // A null `from` is no sender.
    const senderless = JSON.stringify({
      ...buildEvent({ providerMessageId: "msg_2" }),
      from: null,
    });
    expect(await adapter.ingestInbound(senderless, sign(senderless))).toEqual({
      status: "rejected",
      reason: "no_sender",
    });
  });
});

describe("EmailAdapter.send", () => {
  it("replies on-thread after an inbound (uses inReplyToMessageId)", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    adapter.onInbound(async () => {});

    const raw = JSON.stringify(buildEvent());
    await adapter.ingestInbound(raw, sign(raw));

    const receipt = await adapter.send("t1" as ChatId, { text: "my reply" });

    expect(provider.sent).toHaveLength(1);
    // Multipart: markdown text + rendered HTML.
    expect(provider.sent[0].inReplyToMessageId).toBe("msg_1");
    expect(provider.sent[0].text).toBe("my reply");
    expect(provider.sent[0].html).toContain("my reply");
    expect(provider.sent[0].to).toBeUndefined();
    // The provider's thread id names the conversation the email went out in.
    expect(receipt).toEqual({ chatId: "t_out", messageId: "m_out" });
  });

  /** A mailbox holding one email, `<CAF123@mail.example.com>`, in thread t1,
   *  that knows no other. */
  const holding = () =>
    makeProvider({
      getMessage: rs.fn(async (messageId: string) => {
        if (messageId !== "<CAF123@mail.example.com>") {
          throw new MailProviderError("not found", 404);
        }
        return { threadId: "t1", providerMessageId: messageId } as never;
      }),
    });

  it("answers the email a reply names, in In-Reply-To", async () => {
    const provider = holding();
    const adapter = makeAdapter(provider);

    await adapter.send("t1" as ChatId, {
      text: "On it",
      replyToMessageId: "<CAF123@mail.example.com>",
    });

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].inReplyToMessageId).toBe("<CAF123@mail.example.com>");
    expect(provider.listMessages).not.toHaveBeenCalled();
  });

  it("passes on a provider failure to look a quoted email up, and sends nothing", async () => {
    const provider = makeProvider({
      getMessage: rs.fn(async () => {
        throw new MailProviderError("unavailable", 503);
      }),
    });
    const adapter = makeAdapter(provider);

    await expect(
      adapter.send("t1" as ChatId, {
        text: "On it",
        replyToMessageId: "<CAF123@mail.example.com>",
      }),
    ).rejects.toMatchObject({ name: "MailProviderError", status: 503 });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("refuses a chat-style reply to an email outside the thread it goes to, and sends nothing", async () => {
    const provider = holding();
    const adapter = makeAdapter(provider);
    const quote = { text: "On it", replyToMessageId: "<CAF123@mail.example.com>" };

    for (const address of ["t2", "bob@example.com", "guardian", "  "]) {
      await expect(adapter.send(address as ChatId, quote)).rejects.toMatchObject({
        reason: "reply_unaddressable",
      });
    }
    await expect(
      adapter.send("t1" as ChatId, { kind: "email", to: "bob@example.com", ...quote }),
    ).rejects.toMatchObject({ reason: "reply_unaddressable" });
    await expect(
      adapter.send("t1" as ChatId, { ...quote, replyToMessageId: "<unknown@mail.example.com>" }),
    ).rejects.toMatchObject({ reason: "reply_unaddressable" });
    // Rome Cloud may answer an email its provider does not know with its own
    // status, forwarding the provider's beside it.
    provider.getMessage = rs.fn(async () => {
      throw new MailProviderError("mail_provider_error", 502, "mail_provider_error", 404);
    });
    await expect(adapter.send("t1" as ChatId, quote)).rejects.toMatchObject({
      reason: "reply_unaddressable",
    });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("answers a quoted email in an email thread whose id holds an @", async () => {
    const provider = makeProvider({
      getMessage: rs.fn(
        async (messageId: string) =>
          ({ threadId: "opaque@thread-id", providerMessageId: messageId }) as never,
      ),
    });
    const adapter = makeAdapter(provider);

    await adapter.send("opaque@thread-id" as ChatId, {
      kind: "email",
      text: "On it",
      replyToMessageId: "<CAF123@mail.example.com>",
    });

    expect(provider.getMessage).toHaveBeenCalledTimes(1);
    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].inReplyToMessageId).toBe("<CAF123@mail.example.com>");
    expect(provider.sent[0].to).toBeUndefined();
  });

  it("refuses an empty reply before looking the quoted email up", async () => {
    const provider = holding();
    const adapter = makeAdapter(provider);

    await expect(
      adapter.send("t1" as ChatId, { text: "  ", replyToMessageId: "<CAF123@mail.example.com>" }),
    ).rejects.toMatchObject({ reason: "empty" });
    expect(provider.getMessage).not.toHaveBeenCalled();
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("answers inReplyToMessageId over a chat-style reply", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await adapter.send("t1" as ChatId, {
      kind: "email",
      text: "On it",
      inReplyToMessageId: "msg_9",
      replyToMessageId: "<CAF123@mail.example.com>",
    });

    expect(provider.sent[0].inReplyToMessageId).toBe("msg_9");
  });

  it("refuses a reply to an id that is not an email's Message-ID, and sends nothing", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await expect(
      adapter.send("t1" as ChatId, { text: "On it", replyToMessageId: "12345" }),
    ).rejects.toMatchObject({ name: "ChannelSendRefused", reason: "reply_unaddressable" });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("starts a fresh email when a chat-style conversation names an address", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await adapter.send("zoolsher@gmail.com" as ChatId, { text: "cold open" });

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].to).toBe("zoolsher@gmail.com");
    expect(provider.sent[0].text).toBe("cold open");
    expect(provider.sent[0].html).toContain("cold open");
    expect(provider.sent[0].inReplyToMessageId).toBeUndefined();
  });

  it("addresses a new email via the email union: to + subject + cc, resolving guardian", async () => {
    const provider = makeProvider();
    // The `guardian` recipient alias resolves via the guardian address the
    // adapter reads from settings config at start().
    const adapter = new EmailAdapter({
      provider,
      settingsRepo: {
        get: async () => ({ enabled: true, guardianEmail: GUARDIAN }),
        set: async () => {},
      } as unknown as SettingsRepository,
      config: { address: "slug@mail.romeos.cc", inboundSecret: INBOUND_SECRET },
    });
    await adapter.start();

    await adapter.send("" as ChatId, {
      kind: "email",
      text: "**hi**",
      to: ["guardian", "Other <other@x.com>"],
      subject: "Hello",
      cc: ["c@x.com"],
    });

    expect(provider.sent).toHaveLength(1);
    const sent = provider.sent[0];
    expect(sent.to).toEqual([GUARDIAN, "other@x.com"]);
    expect(sent.subject).toBe("Hello");
    expect(sent.cc).toEqual(["c@x.com"]);
    expect(sent.text).toBe("**hi**");
    expect(sent.html).toContain(">hi</strong>");
    expect(sent.inReplyToMessageId).toBeUndefined();
  });

  it("replies on-thread when an explicit inReplyToMessageId is given (no thread map needed)", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await adapter.send("t-restarted" as ChatId, {
      kind: "email",
      text: "after restart",
      inReplyToMessageId: "msg_persisted",
    });

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].inReplyToMessageId).toBe("msg_persisted");
    expect(provider.sent[0].to).toBeUndefined();
  });

  it("sanitizes app-provided HTML and derives a text/plain alternative", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await adapter.send("" as ChatId, {
      kind: "email",
      to: "report@x.com",
      subject: "Report",
      html: "<p>Safe</p><script>alert(1)</script>",
    });

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].html).toContain("Safe");
    expect(provider.sent[0].html).not.toContain("<script");
    expect(provider.sent[0].text).toContain("Safe");
  });

  it("refuses a message with nothing to send, and calls no provider", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await expect(adapter.send("t-empty" as ChatId, { text: "   " })).rejects.toMatchObject({
      name: "ChannelSendRefused",
      reason: "empty",
    });

    expect(provider.sent).toHaveLength(0);
    expect(provider.listMessages).not.toHaveBeenCalled();
  });

  it("refuses an email with its own HTML and a card, and calls no provider", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await expect(
      adapter.send("zoolsher@gmail.com" as ChatId, {
        kind: "email",
        html: "<p>Report</p>",
        parts: [
          {
            type: "approval_card",
            approvalId: "approval-1",
            actionName: "send_message",
            preview: { kind: "generic", title: "Send email", summary: "Send it." },
            status: "pending",
          },
        ],
      }),
    ).rejects.toMatchObject({ name: "ChannelSendRefused", reason: "part_unsupported" });
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("sends an approval card as the card's plain-text version", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await adapter.send("zoolsher@gmail.com" as ChatId, {
      parts: [
        {
          type: "approval_card",
          approvalId: "approval-1",
          actionName: "send_message",
          preview: { kind: "generic", title: "Send email", summary: "The agent wants to send." },
          status: "pending",
        },
      ],
    });

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0].text).toContain("Approval needed: Send email");
    expect(provider.sent[0].text).toContain("The agent wants to send.");
  });

  it("names the rejected recipient and the fix when no address resolves", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await expect(
      adapter.send("" as ChatId, { kind: "email", to: "not-an-address", text: "hi" }),
    ).rejects.toThrow('"not-an-address" is not an email address. No email was sent.');
    await expect(
      adapter.send("" as ChatId, { kind: "email", to: "guardian", text: "hi" }),
    ).rejects.toThrow("Rome has no guardian email address yet");
    await expect(adapter.send("guardian" as ChatId, { text: "hi" })).rejects.toThrow(
      "Rome has no guardian email address yet",
    );
    expect(provider.listMessages).not.toHaveBeenCalled();
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("rejects an explicit email request whose body is empty", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);

    await expect(
      adapter.send("" as ChatId, { kind: "email", to: "a@example.com", text: "   " }),
    ).rejects.toThrow("Email requires non-empty text or HTML. No email was sent.");
    expect(provider.send).not.toHaveBeenCalled();
  });

  it("points dashboard links at the instance's public origin", async () => {
    rs.stubEnv("PANTHEON_INSTANCE_ORIGIN", "https://acme.romeos.cc");
    try {
      const provider = makeProvider();
      const adapter = makeAdapter(provider);

      await adapter.send("zoolsher@gmail.com" as ChatId, {
        text: "Open [file.md](</memory/topics/file.md>)",
      });

      expect(provider.sent[0].text).toBe(
        "Open [file.md](<https://acme.romeos.cc/memory/topics/file.md>)",
      );
      expect(provider.sent[0].html).toContain(
        'href="https://acme.romeos.cc/memory/topics/file.md"',
      );
      expect(provider.sent[0].html).toContain('href="https://acme.romeos.cc/settings"');
    } finally {
      rs.unstubAllEnvs();
    }
  });
});

describe("EmailAdapter inbound attachments", () => {
  let sandboxHome: string;

  beforeEach(async () => {
    sandboxHome = await mkdtemp(join(tmpdir(), "rome-email-"));
    rs.stubEnv("HOME", sandboxHome);
    rs.stubEnv("ROME_PROFILE", "email-test");
  });

  afterEach(async () => {
    rs.unstubAllEnvs();
    rs.unstubAllGlobals();
    await rm(sandboxHome, { recursive: true, force: true });
  });

  it("surfaces an attachment manifest and pulls bytes via presigned URL", async () => {
    const bytes = Buffer.from("hello-bytes");
    const fetchMock = rs.fn(async () => new Response(bytes, { status: 200 }));
    rs.stubGlobal("fetch", fetchMock);

    const provider = makeProvider({
      getAttachment: rs.fn(async () => ({
        downloadUrl: "https://files.example/presigned",
        expiresAt: new Date(0).toISOString(),
        filename: "doc.pdf",
        contentType: "application/pdf",
        size: bytes.length,
      })),
    });
    const adapter = makeAdapter(provider);
    const received: ChannelMessage[] = [];
    adapter.onInbound(async (m) => {
      received.push(channelMessageOf(m, "email"));
    });

    const event = buildEvent({
      hasAttachment: true,
      attachments: [
        { blobId: "att_1", name: "doc.pdf", size: bytes.length, type: "application/pdf" },
      ],
    });
    const raw = JSON.stringify(event);
    await adapter.ingestInbound(raw, sign(raw));

    expect(received).toHaveLength(1);
    expect(received[0].attachments).toHaveLength(1);
    expect(received[0].attachments[0].type).toBe("document");

    const saved = await adapter.saveIncomingAttachments(received[0]);
    expect(provider.getAttachment).toHaveBeenCalledWith("msg_1", "att_1");
    expect(fetchMock).toHaveBeenCalledWith("https://files.example/presigned", expect.anything());
    expect(saved[0].localPath).toBeTruthy();
    // Saved under the same channel/conversation/message path as before.
    expect(saved[0].localPath).toContain(join("channel-attachments", "email", "t1", "msg_1"));

    rs.unstubAllGlobals();
  });

  it("returns the attachments unchanged for a message it did not ingest", async () => {
    const provider = makeProvider();
    const adapter = makeAdapter(provider);
    const attachments = [{ type: "document" as const, fileName: "doc.pdf" }];

    const saved = await adapter.saveIncomingAttachments({
      channel: "email",
      direction: "inbound",
      messageId: "msg_unknown",
      chatId: "t1" as ChatId,
      senderId: GUARDIAN,
      text: "",
      attachments,
      timestamp: new Date(0),
    });

    expect(saved).toBe(attachments);
    expect(provider.getAttachment).not.toHaveBeenCalled();
  });
});

describe("EmailAdapter.start guardian resolution", () => {
  it("seeds the guardian from the Rome Cloud account email when none is configured", async () => {
    const provider = makeProvider();
    const stored: Record<string, unknown> = {};
    const settingsRepo = {
      get: rs.fn(async () => stored.email),
      set: rs.fn(async (key: string, value: unknown) => {
        stored[key] = value;
      }),
    } as unknown as SettingsRepository;

    const adapter = new EmailAdapter({
      provider,
      settingsRepo,
      // No guardianEmail in settings → self-heal resolves it from Rome Cloud.
      config: { address: "slug@mail.romeos.cc", inboundSecret: INBOUND_SECRET },
      ownerEmailResolver: async () => "Owner@Example.com",
    });

    await adapter.start();

    // start() never provisions (route-driven grant).
    expect(provider.provision).not.toHaveBeenCalled();
    // Normalized (lowercased) and persisted back into the email setting.
    expect(settingsRepo.set).toHaveBeenCalledWith(
      "email",
      expect.objectContaining({ guardianEmail: "owner@example.com" }),
    );
  });

  it("keeps a settings-configured guardian email and never calls the cloud resolver", async () => {
    const provider = makeProvider();
    // guardianEmail is durable settings config: the row carries it, and start()
    // reads it from there rather than the grant material.
    const settingsRepo = {
      get: rs.fn(async () => ({ enabled: true, guardianEmail: "set@example.com" })),
      set: rs.fn(async () => {}),
    } as unknown as SettingsRepository;
    const resolver = rs.fn(async () => "owner@example.com");

    const adapter = new EmailAdapter({
      provider,
      settingsRepo,
      config: { address: "slug@mail.romeos.cc", inboundSecret: INBOUND_SECRET },
      ownerEmailResolver: resolver,
    });

    await adapter.start();

    expect(resolver).not.toHaveBeenCalled();
  });

  it("resolves guardianEmail from Rome Cloud on a later boot when it was unresolvable at connect", async () => {
    const provider = makeProvider();
    // A single settings store shared across two boots (the row persists).
    const stored: Record<string, unknown> = { email: { enabled: true } };
    const settingsRepo = {
      get: rs.fn(async (key: string) => stored[key]),
      set: rs.fn(async (key: string, value: unknown) => {
        stored[key] = value;
      }),
    } as unknown as SettingsRepository;

    // Rome Cloud can't answer yet at connect-time boot.
    let ownerEmail: string | undefined;
    const bootAdapter = () =>
      new EmailAdapter({
        provider,
        settingsRepo,
        config: { address: "slug@mail.romeos.cc", inboundSecret: INBOUND_SECRET },
        ownerEmailResolver: async () => ownerEmail,
      });

    // Boot 1 (connect): unresolvable → gate stays closed, nothing persisted.
    await bootAdapter().start();
    expect((stored.email as { guardianEmail?: string }).guardianEmail).toBeUndefined();

    // Boot 2 (a later restart): Rome Cloud now returns the account email, so the
    // self-heal resolves + persists it (normalized).
    ownerEmail = "Owner@Example.com";
    await bootAdapter().start();
    expect((stored.email as { guardianEmail?: string }).guardianEmail).toBe("owner@example.com");
  });
});
