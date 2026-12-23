// The Feishu descriptor. Layers under test:
//   1. isFeishuAuthError / descriptor shape — pure, no transport.
//   2. Talker fault mapping via a fake LarkChannel (injected through
//      createChannel): a bad-credential connect at start → CredentialRejected,
//      an `error` event → CredentialRejected (auth) or Disconnected (transport).
//   3. inbound/outbound messages map through the Connection's talker.

import { afterEach, describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { sendThrough } from "../../../chats/connected-accounts/connection-ports.js";
import { settled } from "../../actor/talker.js";
import { fakeKit, driven, type DrivenTalker } from "../../test-fixtures.js";
import type { ChatId } from "@rome-os/app-runtime";
import {
  type CardActionEvent,
  LarkChannelError,
  type NormalizedMessage as LarkMessage,
  type SendInput,
  type SendOptions,
} from "@larksuiteoapi/node-sdk";
import { isFeishuAuthError } from "./feishu.js";
import { createTestDb } from "../../../test/db.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { DrizzleConnectionsRepository } from "../../repository-db.js";
import { ConnectionRegistry } from "../../registry.js";
import type { Connection, ProfileRecord, StreamFault } from "../../types.js";
import { createFeishuDescriptor, feishuRegistrationAddons } from "./descriptor.js";

// A fresh drizzle-backed ledger per test; opened DBs are closed after each test.
const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});
function makeLedger(): DrizzleConnectionsRepository {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new DrizzleConnectionsRepository(db);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** A fake LarkChannel: captures event handlers, records sends, and lets a test
 *  reject connect() (bad credentials) or fire an `error` event on demand. */
class FakeLarkChannel {
  handlers = new Map<string, (arg: unknown) => unknown>();
  sent: Array<{ to: string; input: SendInput; opts?: SendOptions }> = [];
  addedReactions: Array<{ messageId: string; emojiType: string; reactionId: string }> = [];
  removedReactions: Array<{ messageId: string; reactionId: string }> = [];
  connected = false;
  botIdentity = { openId: "ou_bot", name: "Rome" };
  connectError: Error | null = null;
  /** The SDK's socket client, which keeps trying after connect() fails. */
  rawWsClient = {
    trying: true,
    close(): void {
      this.trying = false;
    },
  };

  on(name: string, handler: (arg: unknown) => unknown): () => void {
    this.handlers.set(name, handler);
    return () => this.handlers.delete(name);
  }
  async connect(): Promise<void> {
    if (this.connectError) throw this.connectError;
    this.connected = true;
  }
  async disconnect(): Promise<void> {
    this.connected = false;
  }
  async send(to: string, input: SendInput, opts?: SendOptions) {
    this.sent.push({ to, input, opts });
    return { messageId: "om_sent" };
  }
  async updateCard(): Promise<void> {}
  async getChatInfo(chatId: string) {
    return { chatId, name: "Design Team", chatType: "group" as const };
  }
  async addReaction(messageId: string, emojiType: string): Promise<string> {
    const reactionId = `reaction-${this.addedReactions.length + 1}`;
    this.addedReactions.push({ messageId, emojiType, reactionId });
    return reactionId;
  }
  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    this.removedReactions.push({ messageId, reactionId });
  }
  emitError(err: unknown): void {
    const handler = this.handlers.get("error");
    if (!handler) throw new Error("no error handler registered");
    handler(err);
  }
  async emitMessage(over: Partial<LarkMessage> = {}): Promise<void> {
    const handler = this.handlers.get("message");
    if (!handler) throw new Error("no message handler registered");
    await handler({
      messageId: "om_1",
      chatId: "oc_chat",
      chatType: "p2p",
      senderId: "ou_alice",
      senderName: "Alice",
      content: "hi",
      rawContentType: "text",
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: 1700000000000,
      ...over,
    } as LarkMessage);
  }
}

function makeDescriptor(channel: FakeLarkChannel) {
  return createFeishuDescriptor({
    chatSettings: {
      observe: () => {},
      get: async () => ({
        effective: {
          enabled: true,
          activation: {
            mode: "mention",
            botMessages: "ignore",
            whenOthersMentioned: "ignore",
          },
          replies: { placement: "thread" },
          routing: { agentName: null },
        },
        overrides: {},
        inherited: {},
        supportedFields: ["enabled", "activation.mode", "replies.placement", "routing.agentName"],
      }),
    } as never,
    pressed: async () => false,
    listAgents: () => ["main"],
    createChannel: () => channel as never,
  });
}

const validCred = () => ({
  material: { appId: "cli_x", appSecret: "s3cr3t", domain: "feishu" },
  expiresAt: "never" as const,
});

describe("isFeishuAuthError", () => {
  it("is true for a permission_denied LarkChannelError and Feishu auth codes", () => {
    expect(isFeishuAuthError(new LarkChannelError("permission_denied", "denied"))).toBe(true);
    expect(isFeishuAuthError({ code: 99991663, message: "tenant token" })).toBe(true);
    expect(isFeishuAuthError({ code: 10003 })).toBe(true);
    expect(isFeishuAuthError(new Error("invalid app_secret"))).toBe(true);
  });

  it("is false for transport errors and unrelated codes", () => {
    expect(isFeishuAuthError(new LarkChannelError("send_timeout", "timed out"))).toBe(false);
    expect(isFeishuAuthError(new LarkChannelError("not_connected", "no ws"))).toBe(false);
    expect(isFeishuAuthError({ code: 500 })).toBe(false);
    expect(isFeishuAuthError(new Error("ECONNRESET"))).toBe(false);
    expect(isFeishuAuthError(undefined)).toBe(false);
  });
});

describe("where the tools reach an app", () => {
  it.each([
    { stored: "lark", kept: "lark", reached: "https://open.larksuite.com" },
    { stored: "feishu", kept: "feishu", reached: "https://open.feishu.cn" },
    // A connection from before the profile, or the credential, named the domain.
    { stored: undefined, kept: "lark", reached: "https://open.larksuite.com" },
    { stored: "lark", kept: undefined, reached: "https://open.larksuite.com" },
    { stored: undefined, kept: undefined, reached: "https://open.feishu.cn" },
  ])("profile $stored, credential $kept: $reached", ({ stored, kept, reached }) => {
    const asked: string[] = [];
    const { service, address } = createFeishuDescriptor({
      chatSettings: {} as never,
      listAgents: () => [],
      requestAs: (to) => {
        asked.push(to);
        return () => Effect.never;
      },
    });
    service!.open({
      address: (address as (profile: ProfileRecord) => string)({ domain: stored }),
      credential: {
        material: { appId: "cli_a", appSecret: "synthetic-only", ...(kept && { domain: kept }) },
        expiresAt: "never",
      },
    });
    expect(asked).toEqual([reached]);
  });
});

describe("feishu descriptor shape", () => {
  it("declares one `app` grant and a talker needing it", () => {
    const desc = makeDescriptor(new FakeLarkChannel());
    const tools = desc.service!.tools();
    expect(desc.connectionKind).toBe("feishu");
    expect(desc.grant).toBe("app");
    expect(tools.map((tool) => tool.name)).toEqual([
      "scopes.list",
      "document.read",
      "document.create",
      "document.update",
      "drive.inspect",
      "wiki.spaces",
      "wiki.node.get",
      "wiki.nodes.list",
      "base.get",
      "base.tables.list",
      "base.fields.list",
      "base.records.list",
      "sheets.info",
      "sheets.cells.read",
      "calendar.events.list",
      "calendar.event.get",
      "calendar.events.search",
      "calendar.event.create",
      "im.messages.list",
    ]);
    expect(
      tools.filter((tool) => tool.annotations?.readOnlyHint === false).map((tool) => tool.name),
    ).toEqual(["document.create", "document.update", "calendar.event.create"]);
    const docCreate = tools.find((op) => op.name === "document.create");
    const docUpdate = tools.find((op) => op.name === "document.update");
    expect(docCreate?.rome?.appAccess?.approvalPreview?.fields).toContainEqual({
      label: "Content",
      inputPointer: "/content",
    });
    expect(docUpdate?.rome?.appAccess?.approvalPreview?.fields).toContainEqual({
      label: "Content",
      inputPointer: "/content",
    });
    for (const op of tools) {
      expect(op.rome?.appAccess?.approvalPreview?.summary).toBeTruthy();
      const properties = Object.keys(
        (op.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      ).filter((key) => key !== "pageSize" && key !== "pageToken" && key !== "sortOrder");
      const pointers = new Set(
        (op.rome?.appAccess?.approvalPreview?.fields ?? []).map((field) => field.inputPointer),
      );
      for (const key of properties) {
        expect(pointers.has(`/${key}`)).toBe(true);
      }
    }
  });

  it("names an app without a known name by its id", () => {
    const { accountText } = makeDescriptor(new FakeLarkChannel());
    expect(accountText?.({ appId: "cli_a", domain: "feishu" })).toBe("cli_a");
  });

  it("describes its tools without another tool's name, which an app writes in another way", () => {
    const tools = makeDescriptor(new FakeLarkChannel()).service!.tools();
    const said = tools.map(({ description, inputSchema }) =>
      JSON.stringify([description, inputSchema]),
    );
    for (const { name } of tools) expect(said.join()).not.toContain(name);
  });

  it("requests permission to add and remove processing reactions", () => {
    expect(feishuRegistrationAddons().scopes.tenant).toContain("im:message.reactions:write_only");
  });
});

describe("feishu talk lifecycle", () => {
  it("unlocks talk, connects the channel, and delivers inbound once the grant is imported", async () => {
    const channel = new FakeLarkChannel();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeDescriptor(channel));
    const conn = await registry.connect("feishu");
    expect(conn.status().chat).toEqual({ state: "needs-auth", missingGrants: ["app"] });

    await registry.giveGrant(conn.connectionKind, conn.id, "app", validCred());
    await flush();
    expect(conn.status().chat).toEqual({ state: "unlocked" });
    expect(channel.connected).toBe(true);

    const received: string[] = [];
    conn.hearTalker(async (msg) => {
      received.push(`${msg.sender.accountId}/${msg.where.chatId}:${msg.content.text}`);
      return;
    });
    await channel.emitMessage({ content: "hello there" });
    expect(received).toEqual(["ou_alice/oc_chat:hello there"]);

    await expect(sendThrough(conn, "oc_chat" as ChatId, { text: "reply" })).resolves.toEqual({
      messageId: "om_sent",
      chatId: "oc_chat",
    });

    const direct = await conn.withTalker((talker) => talker.directMessaging?.chatFor("ou_alice"));
    expect(direct).toBe("ou_alice");
    await sendThrough(conn, direct!, { text: "paired" });
    expect(channel.sent.at(-1)).toMatchObject({ to: "ou_alice", input: { markdown: "paired" } });
    const session = await conn.withTalker((talker) =>
      talker.activity?.begin({
        chatId: "oc_chat" as ChatId,
        messageId: "om_1",
      }),
    );
    await settled(session!.finish("done"));
    expect(channel.addedReactions).toEqual([
      { messageId: "om_1", emojiType: "Typing", reactionId: "reaction-1" },
    ]);
    expect(channel.removedReactions).toEqual([{ messageId: "om_1", reactionId: "reaction-1" }]);
  });
});

describe("feishu inbound delivery", () => {
  it("delivers the transport's message as apps receive it, field for field", async () => {
    const channel = new FakeLarkChannel();
    const talker = driven(
      makeDescriptor(channel).capabilities.talker!.build(validCred(), fakeKit().kit),
    );
    const delivered: unknown[] = [];
    talker.start(
      (msg) => {
        delivered.push(channelMessageOf(msg, "feishu"));
      },
      () => {},
    );
    await flush();

    // A group message that mentions the bot and replies to an earlier message,
    // with the wire event attached, so every field Feishu sets is present.
    const wire = { event: { message: { message_id: "om_7" } } };
    await channel.emitMessage({
      messageId: "om_7",
      chatType: "group",
      content: "@_user_1 see this",
      mentions: [{ key: "@_user_1", name: "Rome" }],
      mentionedBot: true,
      replyToMessageId: "om_6",
      raw: wire,
    });

    expect(delivered).toStrictEqual([
      {
        channel: "feishu",
        direction: "inbound",
        messageId: "om_7",
        chatId: "oc_chat",
        senderId: "ou_alice",
        senderDisplayName: "Alice",
        text: "Rome see this",
        attachments: [],
        timestamp: new Date(1700000000000),
        replyTo: { messageId: "om_6" },
        thread: { kind: "group", name: "Design Team" },
        addressing: "mention",
        raw: wire,
      },
    ]);
    await talker.stop();
  });
});

// Direct-Talker harness for the raw start()/fault() contract.
function buildTalker(channel: FakeLarkChannel): { talker: DrivenTalker; faults: StreamFault[] } {
  const talker = driven(
    makeDescriptor(channel).capabilities.talker!.build(validCred(), fakeKit().kit),
  );
  const faults: StreamFault[] = [];
  talker.start(
    () => {},
    (err) => faults.push(err),
  );
  return { talker, faults };
}

describe("feishu Talker fault mapping", () => {
  it("maps a bad-credential connect at start to CredentialRejected{ grant: 'app' }", async () => {
    const channel = new FakeLarkChannel();
    channel.connectError = new LarkChannelError("permission_denied", "denied");
    const h = buildTalker(channel);
    await flush();
    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("app");
  });

  it("maps a transport error event to Disconnected", async () => {
    const channel = new FakeLarkChannel();
    const h = buildTalker(channel);
    await flush();
    channel.emitError(new LarkChannelError("not_connected", "ws dropped"));
    await flush();
    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("maps an auth error event to CredentialRejected{ grant: 'app' }", async () => {
    const channel = new FakeLarkChannel();
    const h = buildTalker(channel);
    await flush();
    channel.emitError(new LarkChannelError("permission_denied", "revoked"));
    await flush();
    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(CredentialRejected);
    expect((h.faults[0] as CredentialRejected).grant).toBe("app");
  });
});

describe("feishu Talker stop", () => {
  it("closes the long connection and reports no fault", async () => {
    const channel = new FakeLarkChannel();
    const h = buildTalker(channel);
    await flush();
    expect(channel.connected).toBe(true);
    await h.talker.stop();
    expect(channel.connected).toBe(false);
    expect(channel.handlers.size).toBe(0);
    expect(h.faults).toEqual([]);
  });

  it("closes a connection that opens only after the stop, without waiting for it", async () => {
    const channel = new FakeLarkChannel();
    let opened!: () => void;
    const opening = new Promise<void>((resolve) => {
      opened = resolve;
    });
    channel.connect = async () => {
      await opening;
      channel.connected = true;
    };
    const h = buildTalker(channel);
    await flush();
    await h.talker.stop();
    opened();
    await flush();
    expect(channel.connected).toBe(false);
    expect(h.faults).toEqual([]);
  });

  it("tells a fault once, without waiting for messages still being handled", async () => {
    const channel = new FakeLarkChannel();
    channel.disconnect = () => new Promise(() => {});
    const h = buildTalker(channel);
    await flush();
    channel.emitError(new Error("socket hung up"));
    await flush();
    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    // Nor does stopping it afterwards, as Rome does when it shuts down.
    await h.talker.stop();
  });

  it("stops the SDK from connecting again once opening has failed", async () => {
    const channel = new FakeLarkChannel();
    channel.connectError = new Error("WebSocket handshake did not complete within 15000ms");
    const h = buildTalker(channel);
    await flush();
    expect(h.faults).toHaveLength(1);
    expect(channel.rawWsClient.trying).toBe(false);
  });
});

describe("feishu app-auth fault drives renew-once-then-degrade", () => {
  it("relocks talk after an auth error (a pasted grant's renew is refused)", async () => {
    const channel = new FakeLarkChannel();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeDescriptor(channel));
    const conn = await registry.connect("feishu");
    await registry.giveGrant(conn.connectionKind, conn.id, "app", validCred());
    await flush();
    expect(conn.status().chat).toEqual({ state: "unlocked" });

    channel.emitError(new LarkChannelError("permission_denied", "revoked"));
    await flush();

    expect(conn.isUnlocked("chat")).toBe(false);
    expect(conn.status().chat).toEqual({ state: "needs-auth", missingGrants: ["app"] });
    expect(conn.auth.grants().app).toBe("degraded");

    let reUnlocked: Connection | null = null;
    registry.onUnlocked("chat", (c) => {
      reUnlocked = c;
    });
    channel.connectError = null;
    await registry.giveGrant(conn.connectionKind, conn.id, "app", {
      material: { appId: "cli_x", appSecret: "fresh", domain: "feishu" },
      expiresAt: "never",
    });
    await flush();
    expect(conn.status().chat).toEqual({ state: "unlocked" });
    expect(reUnlocked).not.toBeNull();
  });
});

// Silence unused import warnings for the SDK types re-exported by the descriptor.
export type { CardActionEvent };
