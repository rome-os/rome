// The Email descriptor. Email is push-driven (no live transport
// loop), so its fault mapping is exercised through the out-of-band signal
// documented in descriptor.ts:
//   1. descriptor shape — one grant, a talker needing it.
//   2. registry-level: import unlocks talk; send()/ingestInbound() round-trip
//      through the wrapped EmailAdapter.
//   3. fault mapping: ingestInbound's bad_signature verdict is no fault; adapter.start() rejecting (Rome Cloud outage) →
//      Disconnected.
//   4. end-to-end over the real ConnectionRegistry: a bad-signature deposit
//      leaves the inbox grant and the connection as they were.

import { accessOf } from "../../access.js";
import { Effect } from "effect";
import { heldAccount, fakeKit, driven, type DrivenTalker } from "../../test-fixtures.js";
import type { ChannelMessage } from "@rome-os/app-runtime";
import { chatAttachmentDirectory } from "../../inbound/attachment-files.js";
import { channelMessageOf } from "../../../chats/connected-accounts/channel-message.js";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type {
  MailProvider,
  RomeMailEvent,
  RomeMailMessage,
  SendMailInput,
  SendMailResult,
} from "./rome-cloud-mail.js";
import type { SettingsRepository } from "../../../db/repositories/settings.js";
import type { EmailInboundResult } from "./email-control.js";
import { createTestDb } from "../../../test/db.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { DrizzleConnectionsRepository } from "../../repository-db.js";
import { ConnectionRegistry } from "../../registry.js";
import type { ChatId } from "../../types.js";
import {
  makeEmailDescriptor,
  emailMessaging,
  type EmailDescriptorDeps,
  type EmailInboxMaterial,
} from "./descriptor.js";
import { type ReceiveFault } from "../../messaging/adapter.js";
import { hearAll } from "../../../test/fake-connections.js";
import { describeMessagingAdapter } from "../../../test/messaging-adapter-suite.js";

const INBOUND_SECRET = "test-inbound-secret";
const GUARDIAN = "guardian@example.com";
const ADDRESS = "slug@mail.romeos.cc";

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

function makeProvider(overrides: Partial<MailProvider> = {}): MailProvider & {
  sent: SendMailInput[];
} {
  const sent: SendMailInput[] = [];
  return {
    sent,
    provision: rs.fn(async () => ({ address: ADDRESS, inboundSecret: INBOUND_SECRET })),
    send: async (input: SendMailInput): Promise<SendMailResult> => {
      sent.push(input);
      return { messageId: "m_out", threadId: "t_out" };
    },
    getMessage: async (messageId: string): Promise<RomeMailMessage> => ({
      id: messageId,
      threadId: "t1",
      receivedAt: new Date(0).toISOString(),
      body: { markdown: "hello from the full body" },
      attachments: [],
      hasAttachment: false,
      provider: "agentmail",
      providerMessageId: messageId,
      mailboxAddress: ADDRESS,
      direction: "inbound",
      authentication: { authenticated: true, spam: false, blocked: false },
      labels: [],
    }),
    getAttachment: async () => ({
      downloadUrl: "https://example.com/x",
      expiresAt: new Date(0).toISOString(),
      size: 0,
    }),
    listMessages: async () => ({ messages: [], nextPageToken: undefined }),
    ...overrides,
  };
}

function buildEvent(overrides: Partial<RomeMailEvent> = {}): RomeMailEvent {
  return {
    type: "message.received",
    provider: "agentmail",
    mailboxAddress: ADDRESS,
    id: "evt_1",
    providerMessageId: "msg_1",
    threadId: "t1",
    from: [{ name: "Guardian", email: GUARDIAN }],
    to: [{ email: ADDRESS }],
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

function sign(rawBody: string, secret = INBOUND_SECRET): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

/** An in-memory settings fake satisfying the adapter's get/set surface. The
 *  adapter reads `guardianEmail` (durable config) from here at start(); the grant
 *  material carries only the provisioned coordinates. */
function makeSettingsRepo(
  initial: Record<string, unknown> = {},
): SettingsRepository & { store: Record<string, unknown> } {
  const store: Record<string, unknown> = { ...initial };
  return {
    store,
    get: (async (key: string) => store[key]) as SettingsRepository["get"],
    set: (async (key: string, value: unknown) => {
      store[key] = value;
    }) as SettingsRepository["set"],
  } as SettingsRepository & { store: Record<string, unknown> };
}

function makeDeps(
  provider: MailProvider,
  overrides: Partial<EmailDescriptorDeps> = {},
): EmailDescriptorDeps {
  return {
    provider,
    settingsRepo: makeSettingsRepo(),
    // Never hit the real whoami during tests; guardian stays unresolved
    // unless a test's settings row carries it.
    ownerEmailResolver: async () => undefined,
    ...overrides,
  };
}

const validCred = (material: Partial<EmailInboxMaterial> = {}) => ({
  material: {
    address: ADDRESS,
    inboundSecret: INBOUND_SECRET,
    ...material,
  },
  expiresAt: "never" as const,
});

describe("email descriptor shape", () => {
  it("renew() always refuses", async () => {
    const desc = makeEmailDescriptor(makeDeps(makeProvider()));
    await expect(
      Effect.runPromise(accessOf(desc).renewAccess(heldAccount(validCred()))),
    ).rejects.toBeInstanceOf(CredentialRejected);
  });
});

// A direct-Talker harness bypassing the registry, mirroring telegram's
// buildTalker helper — observes exactly what the builder reports to fault().
function buildTalker(
  provider: MailProvider,
  material: Partial<EmailInboxMaterial> = {},
  depsOverride: Partial<EmailDescriptorDeps> = {},
): {
  talker: DrivenTalker;
  faults: ReceiveFault[];
  start: () => void;
  ingest: (rawBody: string, signature: string) => Promise<EmailInboundResult>;
} {
  const messaging = emailMessaging(makeDeps(provider, depsOverride));
  const { kit, ingress } = fakeKit();
  const talker = driven(messaging.createClient(heldAccount(validCred(material)), kit));
  const faults: ReceiveFault[] = [];
  return {
    talker,
    faults,
    start: () =>
      talker.start(
        () => {},
        (err) => faults.push(err),
      ),
    ingest: async (rawBody, signature) =>
      (ingress()?.({ rawBody, signature }) ??
        Promise.reject(new Error("ingress unavailable"))) as Promise<EmailInboundResult>,
  };
}

describe("email Talker fault mapping", () => {
  it("refuses a deposit whose signature does not verify, without a fault", async () => {
    const provider = makeProvider();
    const h = buildTalker(provider);
    h.start();

    const raw = JSON.stringify(buildEvent());
    const result = await h.ingest(raw, "not-the-right-signature");

    expect(result).toEqual({ status: "rejected", reason: "bad_signature" });
    expect(h.faults).toEqual([]);
  });

  it("does not fault on a well-signed, well-formed deposit", async () => {
    const provider = makeProvider();
    const h = buildTalker(provider);
    h.start();

    const raw = JSON.stringify(buildEvent());
    const result = await h.ingest(raw, sign(raw));

    expect(result.status).toBe("dispatched");
    expect(h.faults).toHaveLength(0);
  });

  it("never provisions from start() — the route is the sole provisioner", async () => {
    const provider = makeProvider();
    const h = buildTalker(provider);
    h.start();
    await flush();

    // start() builds the transport from the grant material it was handed; it must
    // never reach for MailProvider.provision() (grant is
    // setup-driven), and a valid grant produces no fault.
    expect(provider.provision).not.toHaveBeenCalled();
    expect(h.faults).toHaveLength(0);
  });

  it("maps a start() failure to Disconnected (backoff), never a credential fault", async () => {
    // A transport/infra failure at start time (here: the settings store is
    // unreachable while start() reads the durable guardian config) must surface
    // as Disconnected so the registry backs off and rebuilds — it must NOT
    // degrade the (perfectly valid) inbox credential.
    const provider = makeProvider();
    const brokenSettings = {
      get: async () => {
        throw new Error("settings store unreachable");
      },
      set: async () => {},
    } as unknown as SettingsRepository;
    const h = buildTalker(provider, {}, { settingsRepo: brokenSettings });
    h.start();
    await flush();

    expect(provider.provision).not.toHaveBeenCalled();
    expect(h.faults).toHaveLength(1);
    expect(h.faults[0]).toBeInstanceOf(Disconnected);
    expect(h.faults[0]).not.toBeInstanceOf(CredentialRejected);
  });

  it("delivers inbound messages through ingestInbound into deliver()", async () => {
    const provider = makeProvider();
    const messaging = emailMessaging(makeDeps(provider));
    const { kit, ingress } = fakeKit();
    const talker = driven(messaging.createClient(heldAccount(validCred()), kit));
    const received: ChannelMessage[] = [];
    talker.start(
      (msg) => void received.push(channelMessageOf(msg, "email")),
      () => {},
    );

    const raw = JSON.stringify(buildEvent());
    await ingress()?.({ rawBody: raw, signature: sign(raw) });

    expect(received).toHaveLength(1);
    expect(received[0].text).toBe("hello from the full body");
  });

  it("forwards a new email to the provider", async () => {
    const provider = makeProvider();
    const h = buildTalker(provider);
    h.start();

    const receipt = await h.talker.send("" as ChatId, {
      kind: "email",
      to: "someone@example.com",
      text: "hi there",
    });

    expect(provider.sent).toHaveLength(1);
    expect(provider.sent[0]).toMatchObject({ to: "someone@example.com", text: "hi there" });
    expect(receipt).toStrictEqual({ chatId: "t_out", messageId: "m_out" });
  });

  it("forwards saveIncomingAttachments", () => {
    const h = buildTalker(makeProvider());
    h.start();

    expect(h.talker.attachments).toBeDefined();
  });
});

/** A talker whose ingress and deliveries the test drives directly. */
function buildDeliveringTalker(provider: MailProvider): {
  talker: DrivenTalker;
  delivered: ChannelMessage[];
  ingest: (event: RomeMailEvent) => Promise<unknown>;
} {
  const messaging = emailMessaging(makeDeps(provider));
  const { kit, ingress } = fakeKit();
  const talker = driven(messaging.createClient(heldAccount(validCred()), kit));
  const delivered: ChannelMessage[] = [];
  talker.start(
    (msg) => void delivered.push(channelMessageOf(msg, "email")),
    () => {},
  );
  return {
    talker,
    delivered,
    ingest: async (event) => {
      const rawBody = JSON.stringify(event);
      return ingress()?.({ rawBody, signature: sign(rawBody) });
    },
  };
}

describe("email inbound delivery", () => {
  let sandboxHome: string;

  beforeEach(async () => {
    sandboxHome = await mkdtemp(join(tmpdir(), "rome-email-integration-"));
    rs.stubEnv("HOME", sandboxHome);
    rs.stubEnv("ROME_PROFILE", "email-test");
  });

  afterEach(async () => {
    rs.unstubAllEnvs();
    rs.unstubAllGlobals();
    await rm(sandboxHome, { recursive: true, force: true });
  });

  // An authenticated email with a subject and one attachment, so every field
  // email sets is present.
  const event = buildEvent({
    hasAttachment: true,
    attachments: [{ blobId: "att_1", name: "doc.pdf", size: 3, type: "application/pdf" }],
  });

  it("delivers the transport's message as apps receive it, field for field", async () => {
    const h = buildDeliveringTalker(makeProvider());

    await h.ingest(event);

    expect(h.delivered).toStrictEqual([
      {
        channel: "email",
        direction: "inbound",
        messageId: "msg_1",
        chatId: "t1",
        senderId: GUARDIAN,
        senderDisplayName: "Guardian",
        text: "hello from the full body",
        attachments: [{ type: "document", mimeType: "application/pdf", fileName: "doc.pdf" }],
        timestamp: new Date(0),
        thread: { kind: "dm", name: "Hi" },
        raw: event,
      },
    ]);
  });

  it("materializes the attachments of a message it delivered", async () => {
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => new Response(Buffer.from("pdf"), { status: 200 })),
    );
    const getAttachment = rs.fn(async (_messageId: string, _attachmentId: string) => ({
      downloadUrl: "https://files.example/presigned",
      expiresAt: new Date(0).toISOString(),
      size: 3,
    }));
    const h = buildDeliveringTalker(makeProvider({ getAttachment }));
    await h.ingest(event);

    const saved = await h.talker.attachments!.save(h.delivered[0]);

    expect(getAttachment).toHaveBeenCalledWith("msg_1", "att_1");
    expect(saved[0].localPath).toContain(
      join(
        "channel-attachments",
        "email",
        basename(chatAttachmentDirectory("email", "t1")),
        "msg_1",
      ),
    );
  });

  it("returns the attachments unchanged for a message it never ingested", async () => {
    const getAttachment = rs.fn(async () => {
      throw new Error("should not be called");
    });
    const h = buildDeliveringTalker(makeProvider({ getAttachment }));
    const attachments = [{ type: "document" as const, fileName: "doc.pdf" }];

    const saved = await h.talker.attachments!.save({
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
    expect(getAttachment).not.toHaveBeenCalled();
  });
});

describe("email descriptor over a real ConnectionRegistry", () => {
  it("reports needs-auth for talk before the inbox grant is imported", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeEmailDescriptor(makeDeps(makeProvider())), {
      messaging: emailMessaging(makeDeps(makeProvider())),
    });
    const conn = await registry.connect("email");
    expect(conn.status().chat).toEqual({ state: "needs-auth" });
    expect(conn.isUnlocked("chat")).toBe(false);
  });

  it("unlocks talk once the inbox grant is imported and delivers inbound", async () => {
    const provider = makeProvider();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeEmailDescriptor(makeDeps(provider)), {
      messaging: emailMessaging(makeDeps(provider)),
    });
    const conn = await registry.connect("email");
    await registry.giveGrant(conn.connectionKind, conn.id, validCred());

    expect(conn.status().chat).toEqual({ state: "unlocked" });
    const received: ChannelMessage[] = [];
    hearAll(registry, async (msg) => {
      received.push(channelMessageOf(msg, "email"));
      return;
    });

    const raw = JSON.stringify(buildEvent());
    const result = (await registry.ingest(conn.id, {
      rawBody: raw,
      signature: sign(raw),
    })) as { status: string };

    expect(result.status).toBe("dispatched");
    expect(received).toHaveLength(1);
  });

  it("keeps the inbox grant and the connection after a deposit whose signature does not verify", async () => {
    const provider = makeProvider();
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeEmailDescriptor(makeDeps(provider)), {
      messaging: emailMessaging(makeDeps(provider)),
    });
    const conn = await registry.connect("email");
    await registry.giveGrant(conn.connectionKind, conn.id, validCred());
    const raw = JSON.stringify(buildEvent());
    const result = await registry.ingest(conn.id, {
      rawBody: raw,
      signature: "wrong-signature",
    });
    expect(result).toEqual({ status: "rejected", reason: "bad_signature" });
    await flush();

    expect(conn.status().chat).toEqual({ state: "unlocked" });
    expect(conn.grantState()).toBe("authorized");

    const next = (await registry.ingest(conn.id, { rawBody: raw, signature: sign(raw) })) as {
      status: string;
    };
    expect(next.status).toBe("dispatched");
  });
});

describeMessagingAdapter("email", () => {
  const bodies = new Map<string, string>();
  const base = makeProvider();
  const provider = {
    ...base,
    getMessage: async (messageId: string) => ({
      ...(await base.getMessage(messageId)),
      body: { markdown: bodies.get(messageId)! },
    }),
  };
  return {
    descriptor: makeEmailDescriptor(makeDeps(provider)),
    messaging: emailMessaging(makeDeps(provider)),
    credential: validCred(),
    account: { id: ADDRESS, name: ADDRESS, handle: ADDRESS, email: ADDRESS },
    chatId: GUARDIAN as ChatId,
    // A mail to an address starts a thread of its own.
    opens: "t_out" as ChatId,
    heardIn: { chatId: "t1", accountId: GUARDIAN },
    say: (text, { registry, connectionId }) => {
      const messageId = `said-${bodies.size + 1}`;
      bodies.set(messageId, text);
      const rawBody = JSON.stringify(buildEvent({ id: messageId, providerMessageId: messageId }));
      return registry.ingest(connectionId, { rawBody, signature: sign(rawBody) });
    },
    sent: () => base.sent.map((mail) => ({ to: String(mail.to), text: mail.text ?? "" })),
  };
});
