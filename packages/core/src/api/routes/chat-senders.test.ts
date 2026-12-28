import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { backfillLegacyChats } from "../../db/chats-backfill.js";
import { TurnLinks } from "../../sessions/turn-links.js";
import { buildAgent, createTestDb, type TestDb } from "../../test/helpers.js";
import { ChatsWebChatRepository } from "../../webchat/chats-webchat-repository.js";
import { WebChatRepository } from "../../webchat/repository.js";
import {
  guardianSeatCreated,
  inviteMember,
  memberContext,
  memberSignedIn,
  ROME_CLOUD_EMAIL_PLATFORM,
} from "../../access/application/members.js";
import { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import { resolveChatSenders, resolveConnectionSenders, whoWrote } from "./chat-senders.js";
import { resolveReply } from "./webchat-reply.js";

const text = (content: string) => JSON.stringify([{ type: "text", content }]);

describe("resolveChatSenders and resolveReply", () => {
  let testDb: TestDb;
  let repo: ChatsWebChatRepository;
  let links: TurnLinks;

  beforeEach(() => {
    testDb = createTestDb();
    links = new TurnLinks(testDb.db);
    repo = new ChatsWebChatRepository(testDb.db, { links });
  });
  afterEach(() => testDb.close());

  it("keeps legacy Concierge attribution and human identities through startup backfill", async () => {
    const legacy = new WebChatRepository(testDb.db);
    await legacy.createSession("old-chat", "Before the switch");
    const guardian = { kind: "guardian" as const, userId: "seat", via: "cookie" as const };
    await legacy.recordUserInput("old-concierge", "old-chat", text("Find flights"), guardian, {
      platform: "webchat",
      id: "core:concierge",
    });
    await legacy.recordUserInput("old-loopback", "old-chat", text("Loopback"), {
      ...guardian,
      via: "loopback",
    });
    await legacy.recordUserInput("old-cookie", "old-chat", text("Typed"), guardian);
    await legacy.recordUserInput("old-visitor", "old-chat", text("Visitor"), {
      kind: "visitor",
      accountId: "alex",
      email: "alex@example.com",
    });
    await legacy.updateUserInput("old-chat", {
      type: "input_status",
      inputId: "old-concierge",
      state: "consumed",
    });
    backfillLegacyChats(testDb.db);
    const deps = {
      db: testDb.db,
      // No agent name set: the Concierge goes by the main agent's default name.
      settingsRepo: { get: async (key: string) => (key === "agentName" ? null : "Ray") },
      agentLoader: { list: () => [buildAgent("core:concierge")] },
      appCatalog: { get: () => undefined },
    } as never;
    const sources = await repo.getUserMessageSources("old-chat");
    expect(sources).toEqual(new Map([["old-concierge", "core:concierge"]]));
    const senders = await resolveChatSenders(
      deps,
      await repo.getUserMessageActors("old-chat"),
      sources,
    );
    expect(senders.get("old-concierge")).toMatchObject({ kind: "automated", name: "Rome" });
    expect(senders.get("old-concierge")).not.toHaveProperty("onBehalfOf");
    expect(senders.get("old-loopback")).toMatchObject({ kind: "guardian", name: "Ray" });
    expect(senders.get("old-cookie")).toMatchObject({ kind: "guardian", name: "Ray" });
    expect(senders.get("old-visitor")).toMatchObject({
      kind: "visitor",
      name: "alex@example.com",
      accountId: "alex",
    });
    expect(await repo.getReplyTarget("old-chat", "old-concierge")).not.toBeNull();
    const page = await repo.getMessagesPage("old-chat", { limit: 10 });
    expect(page.rows.map((message) => message.id).sort()).toEqual([
      "old-concierge",
      "old-cookie",
      "old-loopback",
      "old-visitor",
    ]);
  });

  it.each([
    "cookie",
    "loopback",
  ] as const)("reads a Concierge input speaking for the guardian via %s", async (via) => {
    await repo.createSession("concierge-source", "Concierge");
    const actor = { kind: "guardian" as const, userId: "seat", via };
    await repo.recordUserInput("concierge-input", "concierge-source", "[]", actor, {
      platform: "webchat",
      id: "core:concierge",
    });
    await repo.updateUserInput("concierge-source", {
      type: "input_status",
      inputId: "concierge-input",
      state: "consumed",
    });
    const target = await repo.getReplyTarget("concierge-source", "concierge-input");
    expect(target?.senderId).toBe("core:concierge");
    expect(target?.actor?.kind).toBe("guardian");
    expect((await repo.getUserMessageActors("concierge-source")).get("concierge-input")?.kind).toBe(
      "guardian",
    );
    expect(await repo.getUserMessageSources("concierge-source")).toEqual(
      new Map([["concierge-input", "core:concierge"]]),
    );
    const deps = {
      db: testDb.db,
      webchatRepo: repo,
      settingsRepo: { get: async (key: string) => (key === "agentName" ? "Milo" : "Ray") },
      agentLoader: { list: () => [buildAgent("core:concierge")] },
      appCatalog: { get: () => undefined },
    } as never;
    const senders = await resolveChatSenders(
      deps,
      await repo.getUserMessageActors("concierge-source"),
      await repo.getUserMessageSources("concierge-source"),
    );
    expect(senders.get("concierge-input")).toMatchObject({
      kind: "automated",
      name: "Milo",
      onBehalfOf: { kind: "guardian", name: "Ray" },
    });
    await repo.recordUserInput(
      "concierge-quote",
      "concierge-source",
      JSON.stringify([{ type: "text", content: "Status?" }]),
      actor,
      { platform: "webchat", id: "core:concierge" },
    );
    await repo.updateUserInput("concierge-source", {
      type: "input_status",
      inputId: "concierge-quote",
      state: "consumed",
    });
    const quote = await resolveReply(deps, {
      sessionId: "concierge-source",
      messageId: "concierge-quote",
      ownRowOnly: true,
    });
    expect(quote).toMatchObject({ ok: true, part: { author: "automated", name: "Milo" } });
    if (quote.ok) expect(quote.promptElement).toContain('who="agent Milo">Status?</message>');
  });
});

describe("whoWrote", () => {
  it("names a person by name and role, as a connected account's sender reads", () => {
    expect(whoWrote({ kind: "guardian", name: "Ana Lopez", avatarUrl: null })).toBe(
      "Ana Lopez, guardian",
    );
    expect(whoWrote({ kind: "guardian", name: null, avatarUrl: null })).toBe("guardian");
    expect(
      whoWrote({ kind: "visitor", accountId: "a", name: "bo@example.com", avatarUrl: null }),
    ).toBe("bo@example.com, member");
  });

  it("names what sent an automated message, never a person", () => {
    const automated = { kind: "automated" as const, iconUrl: null };
    expect(whoWrote({ ...automated, sourceType: "routine", name: "Morning brief" })).toBe(
      "routine Morning brief",
    );
    expect(whoWrote({ ...automated, sourceType: null, name: null })).toBe("automation");
  });
});

describe("resolveConnectionSenders", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  it("reads everyone as a participant, the guardian and a member on the team with their Rome name and picture", async () => {
    const ctx = memberContext(testDb.db);
    const guardian = await guardianSeatCreated(ctx, {
      accounts: [{ platform: ROME_CLOUD_EMAIL_PLATFORM, accountId: "ray@example.com" }],
    });
    await ctx.identity.addAccount(guardian.id, { platform: "discord", accountId: "g-1" });
    const member = await inviteMember(ctx, "eric@example.com");
    await ctx.identity.addAccount(member.id, { platform: "discord", accountId: "m-1" });
    await memberSignedIn(ctx, {
      email: "eric@example.com",
      avatarUrl: "https://cloud.example/eric.png",
    });
    const profiles = new AccountProfilesRepository(testDb.db);
    for (const [id, displayName, avatarUrl] of [
      ["m-1", "Eric D", "https://cdn.example/m-1.png"],
      ["p-1", "Ana", "https://cdn.example/p-1.png"],
    ] as const) {
      await profiles.fromMessage(
        { platform: "discord", id },
        { displayName, handle: null, avatarUrl },
      );
    }
    const deps = {
      db: testDb.db,
      settingsRepo: { get: async (key: string) => (key === "guardianName" ? "Ray" : null) },
    } as never;
    const speaker = (accountId: string, name: string | null) => ({
      platform: "discord",
      accountId,
      name,
    });

    const senders = await resolveConnectionSenders(
      deps,
      new Map([
        ["1", speaker("g-1", "ray_on_discord")],
        ["2", speaker("m-1", "eric_on_discord")],
        ["3", speaker("p-1", "ana_on_discord")],
        ["4", speaker("p-2", "Bo")],
      ]),
    );

    expect(senders.get("1")).toEqual({
      kind: "participant",
      accountId: "g-1",
      name: "Ray",
      avatarUrl: null,
      team: "guardian",
    });
    expect(senders.get("2")).toEqual({
      kind: "participant",
      accountId: "m-1",
      // Rome's name for the member: they have none, so their email.
      name: "eric@example.com",
      avatarUrl: "https://cloud.example/eric.png",
      team: "member",
    });
    expect(senders.get("3")).toEqual({
      kind: "participant",
      accountId: "p-1",
      name: "ana_on_discord",
      avatarUrl: "https://cdn.example/p-1.png",
    });
    // No profile yet: the name the message showed, and no picture.
    expect(senders.get("4")).toEqual({
      kind: "participant",
      accountId: "p-2",
      name: "Bo",
      avatarUrl: null,
    });
  });
  it("names each message by the account's profile, else a name any of its messages showed whatever their order, else the handle, else the id", async () => {
    const deps = { db: testDb.db, settingsRepo: { get: async () => null } } as never;
    const said = (name: string | null) => ({ platform: "slack", accountId: "T1/U1", name });
    for (const order of [
      [
        ["1", said("Ben")],
        ["2", said("T1/U1")],
      ],
      [
        ["2", said("T1/U1")],
        ["1", said("Ben")],
      ],
    ] as const) {
      const senders = await resolveConnectionSenders(
        deps,
        new Map(order.map(([id, speaker]) => [id, speaker])),
      );
      expect([senders.get("1")?.name, senders.get("2")?.name]).toEqual(["Ben", "Ben"]);
    }
    // No name anywhere: the handle, never the raw id.
    await new AccountProfilesRepository(testDb.db).fromMessage(
      { platform: "slack", id: "T1/U2" },
      { displayName: null, handle: "bo", avatarUrl: null },
    );
    const senders = await resolveConnectionSenders(
      deps,
      new Map([["3", { platform: "slack", accountId: "T1/U2", name: "T1/U2" }]]),
    );
    expect(senders.get("3")?.name).toBe("bo");
    // Nothing at all: each by their id, so two people still read apart.
    const unnamed = await resolveConnectionSenders(
      deps,
      new Map([
        ["4", { platform: "slack", accountId: "T_A/U_1", name: "T_A/U_1" }],
        ["5", { platform: "slack", accountId: "T_A/U_3", name: null }],
      ]),
    );
    expect([unnamed.get("4")?.name, unnamed.get("5")?.name]).toEqual(["T_A/U_1", "T_A/U_3"]);
  });

  it("names an invited member with no name by their Rome Cloud email, never their platform id", async () => {
    const ctx = memberContext(testDb.db);
    const member = await inviteMember(ctx, "bo@example.com");
    await ctx.identity.addAccount(member.id, { platform: "slack", accountId: "T1/U2" });
    const deps = { db: testDb.db, settingsRepo: { get: async () => null } } as never;
    // Slack's directory gave no name: the message recorded the id.
    const senders = await resolveConnectionSenders(
      deps,
      new Map([["1", { platform: "slack", accountId: "T1/U2", name: "T1/U2" }]]),
    );
    expect(senders.get("1")).toMatchObject({ name: "bo@example.com", team: "member" });
  });

  it("keeps a Discord server's nickname to its own chat, whatever another server put in the profile", async () => {
    const deps = { db: testDb.db, settingsRepo: { get: async () => null } } as never;
    // Server B spoke last: the profile holds its nickname.
    await new AccountProfilesRepository(testDb.db).fromMessage(
      { platform: "discord", id: "d-1" },
      { displayName: "Nick in B", handle: "dee", avatarUrl: "https://cdn.example/d-1.png" },
    );
    const inA = await resolveConnectionSenders(
      deps,
      new Map([["1", { platform: "discord", accountId: "d-1", name: "Nick in A" }]]),
    );
    expect(inA.get("1")).toMatchObject({
      name: "Nick in A",
      avatarUrl: "https://cdn.example/d-1.png",
    });
    // A message that recorded no name reads by the profile's.
    const unnamed = await resolveConnectionSenders(
      deps,
      new Map([["2", { platform: "discord", accountId: "d-1", name: "d-1" }]]),
    );
    expect(unnamed.get("2")?.name).toBe("Nick in B");
  });
});
