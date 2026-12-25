import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import {
  setCurrentActionContextResolver,
  type ActionConfig,
  type ChannelsService,
  type ChatRepository,
} from "@rome-os/app-runtime";
import { createSendMessageAction, executeSendMessage } from "./index.js";
import type { AgentNamesService, SendMessageInput } from "./index.js";

let tempDir = "";
let projectsRoot = "";
let outsideRoot = "";

/** A channels service with one channel, `service`, backed by one Connection. */
function makeAdapter(service = "discord"): ChannelsService {
  return {
    list: rs.fn(async () => [{ name: service, sendable: true }]),
    send: rs.fn(async (_channel, chatId) => ({ chatId })),
    query: async () => [],
  };
}

/** The host's `ctx.access`, answering the guardian's accounts in its order. */
function guardianWith(accounts: { platform: string; id: string }[]) {
  return { guardianAccounts: rs.fn(async () => accounts) };
}

/** A host's chats, which send and record through Chats. A session main opens
 *  at an address is named after it, so a send's session says where it went. */
function host() {
  return {
    ensureChannelChat: rs.fn(async (input: { channel: string; threadId: string }) => ({
      id: `${input.channel}:${input.threadId}`,
      agentName: null,
    })),
    ensureChannelConversation: rs.fn(),
    addMessage: rs.fn(),
    promoteMessageToUser: rs.fn(),
    send: rs.fn(async (_input: Parameters<NonNullable<ChatRepository["send"]>>[0]) => ({
      messageId: "out-1",
    })),
    sendEmail: rs.fn(async (_input: Parameters<NonNullable<ChatRepository["sendEmail"]>>[0]) => ({
      messageId: "msg_1",
      threadId: "t1",
    })),
  };
}

/** That `chats` said one message on `channel` at `threadId`, as main's
 *  session there. */
function expectSent(chats: ReturnType<typeof host>, channel: string, threadId: string) {
  expect(chats.send).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: `${channel}:${threadId}`, channel }),
  );
}

describe("send_message attachments", () => {
  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rome-send-message-"));
    projectsRoot = join(tempDir, "projects");
    outsideRoot = join(tempDir, "outside");
    await mkdir(projectsRoot, { recursive: true });
    await mkdir(outsideRoot, { recursive: true });
    rs.stubEnv("ROME_PROJECTS_ROOT", projectsRoot);
    rs.stubEnv("ROME_PROFILE", "send-message-test");
  });

  afterEach(() => {
    rs.unstubAllEnvs();
    rs.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("sends attachments from the Rome projects workspace", async () => {
    const source = join(projectsRoot, "default", "report.pdf");
    await mkdir(join(projectsRoot, "default"), { recursive: true });
    await writeFile(source, "pdf");
    const safeSource = await realpath(source);
    const chats = host();

    await executeSendMessage(
      makeAdapter(),
      {
        channel: "discord",
        threadId: "thread-1",
        attachments: [{ type: "document", source, caption: "Report" }],
      },
      { chats },
    );

    expect(chats.send).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "discord:thread-1",
        channel: "discord",
        attachments: [{ type: "document", source: safeSource, caption: "Report" }],
      }),
    );
  });

  it("sends a chat upload from the profile assets directory", async () => {
    rs.stubEnv("HOME", tempDir);
    const assetsDir = join(tempDir, ".rome", "send-message-test", "assets");
    await mkdir(assetsDir, { recursive: true });
    const source = join(assetsDir, `${"a".repeat(32)}.png`);
    await writeFile(source, "png");
    const safeSource = await realpath(source);
    const chats = host();

    await executeSendMessage(
      makeAdapter(),
      {
        channel: "discord",
        threadId: "thread-1",
        attachments: [{ type: "image", source }],
      },
      { chats },
    );

    expect(chats.send).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [{ type: "image", source: safeSource }] }),
    );
  });

  it("rejects absolute paths outside allowed attachment roots", async () => {
    const source = join(outsideRoot, "secret.txt");
    await writeFile(source, "secret");
    const adapter = makeAdapter();

    await expect(
      executeSendMessage(adapter, {
        channel: "discord",
        threadId: "thread-1",
        attachments: [{ type: "document", source }],
      }),
    ).rejects.toThrow("Attachment source must be under");

    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("rejects symlinks that escape the allowed workspace", async () => {
    const target = join(outsideRoot, "secret.txt");
    const link = join(projectsRoot, "default", "linked-secret.txt");
    await mkdir(join(projectsRoot, "default"), { recursive: true });
    await writeFile(target, "secret");
    await symlink(target, link);
    const adapter = makeAdapter();

    await expect(
      executeSendMessage(adapter, {
        channel: "discord",
        threadId: "thread-1",
        attachments: [{ type: "document", source: link }],
      }),
    ).rejects.toThrow("Attachment source must be under");

    expect(adapter.send).not.toHaveBeenCalled();
  });
});

describe("send_message email union", () => {
  function makeEmailAdapter(): ChannelsService {
    const adapter = makeAdapter("email");
    (adapter.send as ReturnType<typeof rs.fn>).mockResolvedValue({
      chatId: "t1",
      messageId: "msg_1",
    });
    return adapter;
  }

  it("maps email-specific fields into the email for a new email", async () => {
    const chats = host();
    await executeSendMessage(
      makeEmailAdapter(),
      { channel: "email", to: "guardian", subject: "Hi", cc: ["c@x.com"], text: "body" },
      { chats },
    );

    expect(chats.sendEmail).toHaveBeenCalledTimes(1);
    const [sent] = chats.sendEmail.mock.calls[0]!;
    expect(sent).toMatchObject({ channel: "email", text: "body" });
    expect(sent.threadId).toBeUndefined();
    expect(sent.email).toMatchObject({ to: "guardian", subject: "Hi", cc: ["c@x.com"] });
  });

  it("maps replyToMessageId to email.inReplyToMessageId for an on-thread reply", async () => {
    const chats = host();
    await executeSendMessage(
      makeEmailAdapter(),
      { channel: "email", threadId: "t1", replyToMessageId: "msg_1", text: "reply" },
      { chats },
    );

    const [sent] = chats.sendEmail.mock.calls[0]!;
    expect(sent).toMatchObject({ threadId: "t1", email: { inReplyToMessageId: "msg_1" } });
  });

  it("rejects an email with neither a thread nor a recipient", async () => {
    const adapter = makeEmailAdapter();
    await expect(executeSendMessage(adapter, { channel: "email", text: "x" })).rejects.toThrow(
      /to reply, or a .to. recipient/,
    );
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("allows an html-only email body", async () => {
    const chats = host();
    await executeSendMessage(
      makeEmailAdapter(),
      { channel: "email", to: "x@y.com", html: "<p>hi</p>" },
      { chats },
    );
    const [sent] = chats.sendEmail.mock.calls[0]!;
    expect(sent.email.html).toBe("<p>hi</p>");
  });

  it("rejects email attachments before checking their sources or the body", async () => {
    const adapter = makeEmailAdapter();
    await expect(
      executeSendMessage(adapter, {
        channel: "email",
        to: "x@y.com",
        attachments: [{ type: "document", source: "/outside/any/workspace.txt" }],
      }),
    ).rejects.toThrow("Email attachments are not supported by the mail transport");
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("rejects an email whose text and html are blank", async () => {
    const adapter = makeEmailAdapter();
    await expect(
      executeSendMessage(adapter, { channel: "email", to: "x@y.com", text: " ", html: "" }),
    ).rejects.toThrow("Email requires non-empty `text` or `html`");
    expect(adapter.send).not.toHaveBeenCalled();
  });
});

describe("send_message chat recipient aliases", () => {
  it("forwards WebChat text-block identity unchanged", async () => {
    const adapter = makeAdapter("webchat");
    const parts = [
      {
        type: "text" as const,
        content: "Final answer",
        turnPhase: "final" as const,
        blockIx: 2,
      },
    ];

    await executeSendMessage(adapter, {
      channel: "webchat",
      threadId: "session-1",
      text: "Final answer",
      parts,
      turnId: "turn-1",
    });

    expect(adapter.send).toHaveBeenCalledWith("webchat", "session-1", {
      text: "Final answer",
      parts,
      attachments: undefined,
      replyToMessageId: undefined,
      turnId: "turn-1",
    });
  });

  it("resolves WhatsApp to: guardian through the guardian's account there", async () => {
    const adapter = makeAdapter("whatsapp");
    const chats = host();
    const access = guardianWith([
      { platform: "email", id: "guardian@example.com" },
      { platform: "whatsapp", id: "15551234567@s.whatsapp.net" },
    ]);

    await executeSendMessage(
      adapter,
      {
        channel: "whatsapp",
        to: "guardian",
        text: "hello guardian",
      },
      { access, chats },
    );

    expect(access.guardianAccounts).toHaveBeenCalled();
    expect(chats.send).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "whatsapp:15551234567@s.whatsapp.net",
        channel: "whatsapp",
        text: "hello guardian",
      }),
    );
  });

  it("fails loudly when the guardian has no account on the channel", async () => {
    const adapter = makeAdapter("whatsapp");
    const access = guardianWith([]);

    await expect(
      executeSendMessage(
        adapter,
        {
          channel: "whatsapp",
          to: "guardian",
          text: "hello guardian",
        },
        { access },
      ),
    ).rejects.toThrow('The guardian has no account on channel "whatsapp"');
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("rejects unsupported chat recipient aliases", async () => {
    const adapter = makeAdapter("whatsapp");

    await expect(
      executeSendMessage(adapter, {
        channel: "whatsapp",
        to: "someone-else",
        text: "hello",
      } as unknown as SendMessageInput),
    ).rejects.toThrow('Channel "whatsapp" only supports to: "guardian"');
    expect(adapter.send).not.toHaveBeenCalled();
  });
});

describe("send_message connection choice", () => {
  // A channel no Connection can send on is refused before anything else, so
  // the error names the channel rather than an attachment or a recipient.
  it("refuses an unconfigured channel before checking attachments or recipients", async () => {
    const adapter = makeAdapter("telegram_user");
    const access = guardianWith([]);

    await expect(
      executeSendMessage(adapter, {
        channel: "discord",
        threadId: "thread-1",
        attachments: [{ type: "document", source: "/outside/secret.txt" }],
      }),
    ).rejects.toThrow('No Talk connection registered for "discord"');
    await expect(
      executeSendMessage(
        adapter,
        { channel: "whatsapp", to: "guardian", text: "hello guardian" },
        { access },
      ),
    ).rejects.toThrow('No Talk connection registered for "whatsapp"');
    expect(access.guardianAccounts).not.toHaveBeenCalled();
    expect(adapter.send).not.toHaveBeenCalled();
  });
});

describe("send_message to an account with an opaque id", () => {
  const FIRST = "6f1d2c3b-0000-4000-8000-000000000001";
  const SECOND = "6f1d2c3b-0000-4000-8000-000000000002";

  function accounts(...names: string[]): ChannelsService {
    return {
      list: rs.fn(async () => [
        { name: "telegram", platform: "telegram", sendable: false },
        ...names.map((name) => ({ name, platform: "telegram", sendable: true })),
      ]),
      send: rs.fn(async (_channel, chatId) => ({ chatId })),
      query: async () => [],
    };
  }

  it("sends as the account its id names", async () => {
    const adapter = accounts(FIRST, SECOND);
    const chats = host();

    await executeSendMessage(adapter, { channel: SECOND, threadId: "42", text: "hi" }, { chats });

    expectSent(chats, SECOND, "42");
  });

  it("sends as Rome's one account on a platform it names", async () => {
    const adapter = accounts(FIRST);
    const chats = host();

    await executeSendMessage(
      adapter,
      { platform: "telegram", threadId: "42", text: "hi" },
      { chats },
    );

    expectSent(chats, FIRST, "42");
  });

  it("refuses a platform where Rome has several accounts, naming them", async () => {
    const adapter = accounts(FIRST, SECOND);

    await expect(
      executeSendMessage(adapter, { platform: "telegram", threadId: "42", text: "hi" }),
    ).rejects.toThrow(`Rome has several accounts on "telegram": "${FIRST}", "${SECOND}"`);
    expect(adapter.send).not.toHaveBeenCalled();
  });

  // A bot connected before opaque ids has a channel named after its platform.
  // Its name addresses that bot, and the platform still counts both accounts.

  it("keeps a channel named after its platform apart from the platform", async () => {
    const adapter: ChannelsService = {
      list: rs.fn(async () => [
        { name: "telegram", platform: "telegram", sendable: true },
        { name: FIRST, platform: "telegram", sendable: true },
      ]),
      send: rs.fn(async (_account, chatId) => ({ chatId })),
      query: async () => [],
    };
    const chats = host();

    await executeSendMessage(
      adapter,
      { channel: "telegram", threadId: "42", text: "hi" },
      { chats },
    );
    expectSent(chats, "telegram", "42");
    await expect(
      executeSendMessage(adapter, { platform: "telegram", threadId: "42", text: "hi" }),
    ).rejects.toThrow(`Rome has several accounts on "telegram": "telegram", "${FIRST}"`);
    expect(chats.send).toHaveBeenCalledTimes(1);
  });

  it("refuses a channel named after a platform once its account is gone", async () => {
    const adapter = accounts(FIRST);

    await expect(
      executeSendMessage(adapter, { channel: "telegram", threadId: "42", text: "hi" }),
    ).rejects.toThrow('No Talk connection registered for "telegram"');
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("refuses a platform where Rome has no account it can send as", async () => {
    const adapter = accounts(FIRST);

    await expect(
      executeSendMessage(adapter, { platform: "discord", threadId: "42", text: "hi" }),
    ).rejects.toThrow('No Talk connection registered for "discord"');
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("refuses a message naming both a channel and a platform, or neither", async () => {
    const adapter = accounts(FIRST);

    await expect(
      executeSendMessage(adapter, { channel: FIRST, platform: "telegram", text: "hi" }),
    ).rejects.toThrow("Name either `channel` or `platform`");
    await expect(executeSendMessage(adapter, { threadId: "42", text: "hi" })).rejects.toThrow(
      "Name either `channel` or `platform`",
    );
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("sends as the account by its platform and id where the host names it", async () => {
    const account = { platform: "telegram", id: "8123456789" };
    const adapter: ChannelsService = {
      list: rs.fn(async () => [{ name: FIRST, account, platform: "telegram", sendable: true }]),
      send: rs.fn(async (_account, chatId) => ({ chatId })),
      query: async () => [],
    };
    const chats = host();

    await executeSendMessage(
      adapter,
      { platform: "telegram", threadId: "42", text: "hi" },
      { chats },
    );

    expectSent(chats, FIRST, "42");
  });

  it("resolves to: guardian through the first account on the sending account's platform", async () => {
    const adapter = accounts(FIRST);
    const chats = host();
    // The host lists the account given to the guardian last first.
    const access = guardianWith([
      { platform: "whatsapp", id: "wa-1" },
      { platform: "telegram", id: "2002" },
      { platform: "telegram", id: "1001" },
    ]);

    await executeSendMessage(
      adapter,
      { channel: FIRST, to: "guardian", text: "hi" },
      { access, chats },
    );

    expectSent(chats, FIRST, "2002");
  });

  // `mine` is the guardian's accounts, newest first. One marked * became theirs by
  // connecting it.
  it.each([
    { connected: ["wa-1"], from: "wa-1", mine: ["wa-1*"], to: "wa-1" },
    { connected: ["wa-1", "wa-2"], from: "wa-1", mine: ["wa-2*", "wa-1*"], to: "wa-1" },
    { connected: ["wa-1", "wa-2"], from: "wa-2", mine: ["wa-2*", "wa-1*"], to: "wa-2" },
    // Disconnected again, "wa-2" still does not take them.
    { connected: ["wa-1"], from: "wa-1", mine: ["wa-2*", "wa-1*"], to: "wa-1" },
    // The number the guardian writes from keeps them once it is connected too.
    { connected: ["wa-1"], from: "wa-1", mine: ["own", "wa-1*"], to: "own" },
    { connected: ["wa-1", "own"], from: "wa-1", mine: ["own", "wa-1*"], to: "own" },
    { connected: ["wa-1", "wa-2"], from: "wa-1", mine: ["wa-2*", "own", "wa-1*"], to: "own" },
    // Accounts from before Rome noted this are unmarked.
    { connected: ["wa-1"], from: "wa-1", mine: ["wa-1", "old"], to: "wa-1" },
    { connected: ["wa-1", "wa-2"], from: "wa-1", mine: ["wa-2*", "wa-1", "old"], to: "wa-1" },
    // A bot.
    { connected: ["bot", "own-1"], from: "bot", mine: ["own-1*"], to: "own-1" },
    { connected: ["bot", "own-1"], from: "bot", mine: ["own-1*", "coded"], to: "coded" },
    { connected: ["bot", "own-1"], from: "bot", mine: ["own-2*", "own-1*"], to: "own-1" },
    { connected: ["bot", "own-1", "own-2"], from: "bot", mine: ["own-2*", "own-1*"], to: "own-1" },
    { connected: ["bot"], from: "bot", mine: ["own-2*", "own-1*"], to: "own-2" },
  ])("sends to: guardian from $from of $connected to $to", async ({
    connected,
    from,
    mine,
    to,
  }) => {
    const accountOf = (id: string) => ({ platform: "whatsapp", id });
    const guardianAccountOf = (name: string) =>
      name.endsWith("*")
        ? { ...accountOf(name.slice(0, -1)), byConnecting: true as const }
        : accountOf(name);
    const adapter = {
      ...accounts(),
      list: async () =>
        connected.map((id) => ({
          name: id,
          platform: "whatsapp",
          account: accountOf(id),
          sendable: true,
        })),
    };
    const chats = host();

    await executeSendMessage(
      adapter,
      { channel: from, to: "guardian", text: "hi" },
      { access: guardianWith(mine.map(guardianAccountOf)), chats },
    );

    expectSent(chats, from, to);
  });
});

describe("send_message conversation recording", () => {
  it("refuses a send on a host that cannot record it, and sends nothing", async () => {
    const adapter = makeAdapter();
    const older = {
      ensureChannelChat: rs.fn(async () => ({ id: "channel:discord:thread-1", agentName: null })),
      addMessage: rs.fn(),
      promoteMessageToUser: rs.fn(),
    } as unknown as ChatRepository;

    for (const deps of [{}, { chats: older }]) {
      await expect(
        executeSendMessage(
          adapter,
          { channel: "discord", threadId: "thread-1", text: "Background update" },
          deps,
        ),
      ).rejects.toThrow(
        'This host cannot record a message sent as "discord". No message was sent.',
      );
    }
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("leaves a webchat send to the channel, which writes it into the chat", async () => {
    const adapter = makeAdapter("webchat");
    (adapter.send as ReturnType<typeof rs.fn>).mockResolvedValue({
      messageId: "webchat-out-1",
      chatId: "session-1",
    });
    const ensureChannelChat = rs.fn();
    const send = rs.fn();

    const result = await executeSendMessage(
      adapter,
      { channel: "webchat", threadId: "session-1", text: "Background update" },
      {
        chats: {
          ensureChannelChat,
          send,
          addMessage: rs.fn(),
          promoteMessageToUser: rs.fn(),
        } as unknown as ChatRepository,
      },
    );

    expect(result).toEqual({ status: "ok", data: { messageId: "webchat-out-1" } });
    expect(ensureChannelChat).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("send_message preview", () => {
  const config = {
    name: "send_message",
    type: "system",
    description: "Send a message",
  } as ActionConfig;

  it("renders the message text and a human channel label, omitting raw recipient ids", async () => {
    const action = createSendMessageAction(config, makeAdapter());
    const payload = await action.preview!({
      channel: "telegram",
      threadId: "918273645",
      channelUserId: "918273645",
      text: "Good morning!",
    });

    expect(payload).toEqual({
      kind: "generic",
      title: "Send a message",
      summary: "Good morning!",
      fields: [{ label: "Channel", value: "Telegram" }],
    });
    // The raw thread/user id must never reach the card.
    expect(JSON.stringify(payload)).not.toContain("918273645");
  });

  it("names the platform a message goes to when it names no channel", async () => {
    const action = createSendMessageAction(config, makeAdapter());

    expect(
      await action.preview!({ platform: "whatsapp", to: "guardian", text: "hi" }),
    ).toMatchObject({
      fields: [{ label: "Channel", value: "WhatsApp" }],
    });
    expect(await action.preview!({ platform: "email", to: "a@b.com", text: "hi" })).toMatchObject({
      fields: [{ label: "Channel", value: "Rome Email" }],
    });
    expect(await action.preview!({ platform: "agents", to: "Atlas", text: "hi" })).toMatchObject({
      fields: [
        { label: "Channel", value: "Agents" },
        { label: "To", value: "Atlas" },
      ],
    });
  });

  it("falls back to the raw channel name for an unmapped adapter", async () => {
    const action = createSendMessageAction(config, makeAdapter());
    const payload = await action.preview!({ channel: "matrix", threadId: "t1", text: "hi" });

    expect(payload).toMatchObject({ fields: [{ label: "Channel", value: "matrix" }] });
  });

  it("names the agent a message goes to by name, but never shows an agent id", async () => {
    const action = createSendMessageAction(config, makeAdapter("agents"));
    const id = "0b6f6f8e-8a4c-4f3e-9c9d-2f1a3b4c5d6e";

    expect(await action.preview!({ channel: "agents", to: "Atlas", text: "hi" })).toMatchObject({
      fields: [
        { label: "Channel", value: "Agents" },
        { label: "To", value: "Atlas" },
      ],
    });
    expect(await action.preview!({ channel: "agents", to: id, text: "hi" })).toMatchObject({
      fields: [{ label: "Channel", value: "Agents" }],
    });
    expect(
      JSON.stringify(await action.preview!({ channel: "agents", to: id, text: "hi" })),
    ).not.toContain(id);
  });

  describe("with the account it goes out from", () => {
    const BOT = "0b6f6f8e-8a4c-4f3e-9c9d-2f1a3b4c5d6e";
    const HOME = "1b6f6f8e-8a4c-4f3e-9c9d-2f1a3b4c5d6e";
    const NEWS = "2b6f6f8e-8a4c-4f3e-9c9d-2f1a3b4c5d6e";
    const held = (name: string, platform: string, service: string, account: string | null) => ({
      name,
      platform,
      shownAs: { service, account },
      sendable: true,
    });
    const bot = held(BOT, "telegram", "Telegram bot", "Rome (@rome_bot)");
    const work = held("whatsapp", "whatsapp", "WhatsApp", "+15550001");
    const home = held(HOME, "whatsapp", "WhatsApp", "+15550002");
    const news = held(NEWS, "linkedin", "LinkedIn", null);
    const linkedin = held("linkedin", "linkedin", "LinkedIn", "Ann");
    const personal = held("telegram_user", "telegram", "Telegram account", "Ann (@ann)");
    const left = { name: "old", platform: "telegram", sendable: false };

    it.each([
      { accounts: [bot, left], channel: BOT, shown: "Telegram" },
      { accounts: [work, bot], channel: "whatsapp", shown: "WhatsApp" },
      { accounts: [news], channel: NEWS, shown: "LinkedIn" },
      { accounts: [linkedin], channel: "linkedin", shown: "linkedin" },
      { accounts: [linkedin, news], channel: NEWS, shown: "LinkedIn" },
      { accounts: [bot, personal], channel: BOT, shown: "Telegram bot · Rome (@rome_bot)" },
      { accounts: [work, home], channel: "whatsapp", shown: "WhatsApp · +15550001" },
      { accounts: [work, home], channel: HOME, shown: "WhatsApp · +15550002" },
      { accounts: [work, home], channel: "gone", shown: "gone" },
    ])("shows $shown", async ({ accounts: list, channel, shown }) => {
      const action = createSendMessageAction(config, { ...makeAdapter(), list: async () => list });
      expect(await action.preview!({ channel, threadId: "t1", text: "hi" })).toMatchObject({
        fields: [{ label: "Channel", value: shown }],
      });
    });

    it("still shows a card when the accounts cannot be read", async () => {
      const list = async () => {
        throw new Error("down");
      };
      const action = createSendMessageAction(config, { ...makeAdapter(), list });
      expect(await action.preview!({ channel: "whatsapp", text: "hi" })).toMatchObject({
        fields: [{ label: "Channel", value: "WhatsApp" }],
      });
    });
  });
});

describe("send_message to an agent by name", () => {
  const ATLAS = "0b6f6f8e-8a4c-4f3e-9c9d-2f1a3b4c5d6e";
  const FRIEND_ATLAS = "1c7a7f9e-9b5d-4a4f-8d0e-3a2b4c5d6e7f";

  function names(answer: Awaited<ReturnType<AgentNamesService["resolve"]>>) {
    return { resolve: rs.fn<AgentNamesService["resolve"]>(async () => answer) };
  }

  beforeEach(() =>
    setCurrentActionContextResolver(() => ({ executionId: "e", agentName: "main" })),
  );
  afterEach(() => setCurrentActionContextResolver(null));

  it("sends to the agent the name resolves to", async () => {
    const adapter = makeAdapter("agents");
    const chats = host();
    const agentNames = names({ status: "found", agentId: ATLAS });

    await executeSendMessage(
      adapter,
      { channel: "agents", to: "Atlas", text: "hi" },
      { agentNames, chats },
    );

    expect(agentNames.resolve).toHaveBeenCalledWith("Atlas");
    expectSent(chats, "agents", ATLAS);
  });

  it("refuses a name two agents share, naming each with its id", async () => {
    const adapter = makeAdapter("agents");
    const agentNames = names({
      status: "ambiguous",
      matches: [
        { label: "Atlas (dot)", agentId: ATLAS },
        { label: "Atlas (@friend's dot)", agentId: FRIEND_ATLAS },
      ],
    });

    const sent = executeSendMessage(
      adapter,
      { channel: "agents", to: "Atlas", text: "hi" },
      { agentNames },
    );

    await expect(sent).rejects.toThrow(`"Atlas (dot)" (threadId ${ATLAS})`);
    await expect(sent).rejects.toThrow(`"Atlas (@friend's dot)" (threadId ${FRIEND_ATLAS})`);
    await expect(sent).rejects.toThrow("full name as `to`");
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("offers only the id when the agents share a whole label", async () => {
    const adapter = makeAdapter("agents");
    const agentNames = names({
      status: "ambiguous",
      matches: [
        { label: "Atlas (dot)", agentId: ATLAS },
        { label: "Atlas (dot)", agentId: FRIEND_ATLAS },
      ],
    });

    const sent = executeSendMessage(
      adapter,
      { channel: "agents", to: "Atlas", text: "hi" },
      { agentNames },
    );

    await expect(sent).rejects.toThrow("Send again with the id as `threadId`.");
    await expect(sent).rejects.not.toThrow("full name");
  });

  it("says when no agent has the name, or Agents is not connected", async () => {
    const adapter = makeAdapter("agents");
    const input = { channel: "agents" as const, to: "Atlas", text: "hi" };

    await expect(
      executeSendMessage(adapter, input, { agentNames: names({ status: "none" }) }),
    ).rejects.toThrow('No agent named "Atlas"');
    await expect(
      executeSendMessage(adapter, input, { agentNames: names({ status: "not_connected" }) }),
    ).rejects.toThrow('Channel "agents" is not connected');
    expect(adapter.send).not.toHaveBeenCalled();
  });

  it("sends to an id given as `to` in any case without looking it up", async () => {
    const adapter = makeAdapter("agents");
    const chats = host();
    const agentNames = names({ status: "none" });

    await executeSendMessage(
      adapter,
      { channel: "agents", to: ATLAS.toUpperCase(), text: "hi" },
      { agentNames, chats },
    );

    expect(agentNames.resolve).not.toHaveBeenCalled();
    expectSent(chats, "agents", ATLAS);
  });

  it("reads a padded guardian alias as the alias, as the approval card does", async () => {
    const adapter = makeAdapter("agents");
    const chats = host();
    const agentNames = names({ status: "found", agentId: ATLAS });
    const access = guardianWith([{ platform: "agents", id: ATLAS }]);

    await executeSendMessage(
      adapter,
      { channel: "agents", to: " guardian", text: "hi" },
      { agentNames, access, chats },
    );

    expect(agentNames.resolve).not.toHaveBeenCalled();
    expectSent(chats, "agents", ATLAS);
  });

  it("says what `to` takes on agents when it is empty", async () => {
    const adapter = makeAdapter("agents");

    await expect(
      executeSendMessage(adapter, { channel: "agents", to: " ", text: "hi" }),
    ).rejects.toThrow('Channel "agents" takes an agent\'s name or "guardian" as `to`');
  });

  it("refuses a name from any agent but main, without looking", async () => {
    setCurrentActionContextResolver(() => ({ executionId: "e", agentName: "assistant:assistant" }));
    const adapter = makeAdapter("agents");
    const agentNames = names({ status: "found", agentId: ATLAS });

    await expect(
      executeSendMessage(adapter, { channel: "agents", to: "Atlas", text: "hi" }, { agentNames }),
    ).rejects.toThrow("Only Rome's main agent sends to an agent by name");
    expect(agentNames.resolve).not.toHaveBeenCalled();
  });

  it("refuses a name from an installed app calling through runAction", async () => {
    setCurrentActionContextResolver(() => ({
      executionId: "e",
      agentName: "main",
      callerAppId: "some-app",
    }));
    const adapter = makeAdapter("agents");
    const agentNames = names({ status: "found", agentId: ATLAS });

    await expect(
      executeSendMessage(adapter, { channel: "agents", to: "Atlas", text: "hi" }, { agentNames }),
    ).rejects.toThrow("Only Rome's main agent sends to an agent by name");
    expect(agentNames.resolve).not.toHaveBeenCalled();
  });

  it("says names need the lookup when this Rome has none", async () => {
    const adapter = makeAdapter("agents");

    await expect(
      executeSendMessage(adapter, { channel: "agents", to: "Atlas", text: "hi" }),
    ).rejects.toThrow("Sending to an agent by name is not available");
  });
});

describe("send_message through Chats", () => {
  /** A host's chats that send and record through Chats. */
  function chatsWithWrites(): ChatRepository & {
    send: ReturnType<typeof rs.fn>;
    sendEmail: ReturnType<typeof rs.fn>;
  } {
    return {
      ensureChannelChat: rs.fn(async () => ({ id: "channel:discord:thread-1", agentName: null })),
      ensureChannelConversation: rs.fn(),
      addMessage: rs.fn(),
      promoteMessageToUser: rs.fn(),
      send: rs.fn(async () => ({ messageId: "platform-out-1" })),
      sendEmail: rs.fn(async () => ({ messageId: "msg_2", threadId: "t1" })),
    };
  }

  afterEach(() => setCurrentActionContextResolver(null));

  it("says a message through the session's chat adapter, not the channel", async () => {
    const adapter = makeAdapter();
    const chats = chatsWithWrites();

    const result = await executeSendMessage(
      adapter,
      { channel: "discord", threadId: "thread-1", text: "Background update" },
      { chats },
    );

    expect(result).toEqual({ status: "ok", data: { messageId: "platform-out-1" } });
    expect(adapter.send).not.toHaveBeenCalled();
    expect(chats.ensureChannelChat).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "discord", threadId: "thread-1", agentName: "main" }),
    );
    expect(chats.send).toHaveBeenCalledWith({
      sessionId: "channel:discord:thread-1",
      channel: "discord",
      text: "Background update",
      content: JSON.stringify([{ type: "text", content: "Background update" }]),
      knownToProvider: false,
    });
  });

  it("says it as the run's session when it answers where the run was asked", async () => {
    setCurrentActionContextResolver(() => ({
      executionId: "e",
      agentName: "main",
      turnId: "turn-1",
      channelContext: { channel: "discord", threadId: "thread-1", romeSessionId: "session-1" },
    }));
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter(),
      { channel: "discord", threadId: "thread-1", text: "Done", replyToMessageId: "m-9" },
      { chats },
    );

    expect(chats.ensureChannelChat).not.toHaveBeenCalled();
    expect(chats.send).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        replyToPlatformMessageId: "m-9",
        turnId: "turn-1",
        knownToProvider: true,
      }),
    );
  });

  it("surfaces the platform's refusal", async () => {
    const chats = chatsWithWrites();
    chats.send.mockRejectedValue(new Error("Discord refused the message"));

    await expect(
      executeSendMessage(
        makeAdapter(),
        { channel: "discord", threadId: "thread-1", text: "hi" },
        { chats },
      ),
    ).rejects.toThrow("Discord refused the message");
  });

  it("leaves a webchat send to the channel", async () => {
    const adapter = makeAdapter("webchat");
    const chats = chatsWithWrites();

    await executeSendMessage(
      adapter,
      { channel: "webchat", threadId: "session-1", text: "hi" },
      { chats },
    );

    expect(chats.send).not.toHaveBeenCalled();
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });

  it("sends an email reply through Chats on its thread", async () => {
    const adapter = makeAdapter("email");
    const chats = chatsWithWrites();

    const result = await executeSendMessage(
      adapter,
      {
        channel: "email",
        threadId: "t1",
        replyToMessageId: "msg_1",
        romeSessionId: "session-1",
        text: "reply",
      },
      { chats },
    );

    expect(result).toEqual({ status: "ok", data: { messageId: "msg_2", threadId: "t1" } });
    expect(adapter.send).not.toHaveBeenCalled();
    expect(chats.sendEmail).toHaveBeenCalledWith({
      channel: "email",
      threadId: "t1",
      sessionId: "session-1",
      text: "reply",
      content: JSON.stringify([{ type: "text", content: "reply" }]),
      email: { inReplyToMessageId: "msg_1" },
      knownToProvider: false,
    });
  });

  it("starts a new email thread through Chats as answering no known turn", async () => {
    setCurrentActionContextResolver(() => ({ executionId: "e", agentName: "main", turnId: "t" }));
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter("email"),
      { channel: "email", to: "guardian", subject: "Hi", text: "body", turnId: "turn-1" },
      { chats },
    );

    expect(chats.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        email: { to: "guardian", subject: "Hi" },
        turnId: "turn-1",
        knownToProvider: false,
      }),
    );
    expect(chats.sendEmail.mock.calls[0]![0]).not.toHaveProperty("threadId");
  });

  it("starts a new email thread to its recipient, not the named session's thread", async () => {
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter("email"),
      { channel: "email", to: "a@x.com", subject: "New", text: "body", romeSessionId: "session-1" },
      { chats },
    );

    const sent = chats.sendEmail.mock.calls[0]![0];
    expect(sent).not.toHaveProperty("sessionId");
    expect(sent).not.toHaveProperty("threadId");
    expect(sent.email).toEqual({ to: "a@x.com", subject: "New" });
  });

  it("keeps the session and turn of a reply named by its message alone", async () => {
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter("email"),
      {
        channel: "email",
        replyToMessageId: "msg_1",
        romeSessionId: "session-1",
        turnId: "turn-1",
        knownToProvider: true,
        text: "reply",
      },
      { chats },
    );

    expect(chats.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        email: { inReplyToMessageId: "msg_1" },
        turnId: "turn-1",
        knownToProvider: true,
      }),
    );
  });

  it("answers a message-only reply on the run's email thread, as the run", async () => {
    setCurrentActionContextResolver(() => ({
      executionId: "e",
      agentName: "main",
      turnId: "turn-1",
      channelContext: { channel: "email", threadId: "t1", romeSessionId: "session-1" },
    }));
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter("email"),
      { channel: "email", replyToMessageId: "msg_1", text: "reply" },
      { chats },
    );

    expect(chats.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "t1",
        sessionId: "session-1",
        email: { inReplyToMessageId: "msg_1" },
        turnId: "turn-1",
        knownToProvider: true,
      }),
    );
  });

  it("leaves a message-only reply naming its session off the run's thread", async () => {
    setCurrentActionContextResolver(() => ({
      executionId: "e",
      agentName: "main",
      channelContext: { channel: "email", threadId: "t1", romeSessionId: "session-1" },
    }));
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter("email"),
      { channel: "email", replyToMessageId: "msg_9", romeSessionId: "session-2", text: "reply" },
      { chats },
    );

    const sent = chats.sendEmail.mock.calls[0]![0];
    expect(sent).not.toHaveProperty("threadId");
    expect(sent.sessionId).toBe("session-2");
  });

  it("keeps the run's turn on a message-only reply naming the run's session", async () => {
    setCurrentActionContextResolver(() => ({
      executionId: "e",
      agentName: "main",
      turnId: "turn-1",
      channelContext: { channel: "email", threadId: "t1", romeSessionId: "session-1" },
    }));
    const chats = chatsWithWrites();

    await executeSendMessage(
      makeAdapter("email"),
      { channel: "email", replyToMessageId: "msg_1", romeSessionId: "session-1", text: "reply" },
      { chats },
    );

    expect(chats.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "session-1", turnId: "turn-1", knownToProvider: true }),
    );
  });

  it("refuses an email on a host that offers no sendEmail, and sends nothing", async () => {
    const adapter = makeAdapter("email");
    const { send: _send, sendEmail: _sendEmail, ...older } = chatsWithWrites();

    await expect(
      executeSendMessage(
        adapter,
        { channel: "email", to: "a@example.com", text: "hi" },
        {
          chats: older,
        },
      ),
    ).rejects.toThrow('This host cannot record an email sent as "email". No email was sent.');
    expect(adapter.send).not.toHaveBeenCalled();
  });
});
