import { describe, expect, it } from "@rstest/core";
import { CONCIERGE_AGENT_ID, APP_VISITOR_AGENT_ID, isConciergeChat } from "../webchat/privacy.js";
import { appMainChatIdOf, mainChatIdOf } from "./main-chat.js";
import { ConciergeService, type ConciergeDeps } from "./service.js";

const OWNER = "visitor:acct-ada";
const VISITOR_CHAT = {
  id: "app-visitor-1",
  name: "Notes",
  agentName: APP_VISITOR_AGENT_ID,
  ownerKey: OWNER,
  appId: "notes",
  archivedAt: null,
  workingFolders: [],
  createdAt: new Date(1),
};
const TOPIC = { ...VISITOR_CHAT, id: "topic-1", agentName: CONCIERGE_AGENT_ID, appId: null };
const MAIN = { ...TOPIC, id: mainChatIdOf(OWNER), largeModelSelection: "auto" };

function service(extra: Array<Omit<typeof TOPIC, "appId"> & { appId: string | null }> = []) {
  const rows = new Map([VISITOR_CHAT, TOPIC, MAIN, ...extra].map((chat) => [chat.id, chat]));
  return new ConciergeService({
    settingsRepo: { get: async () => null },
    webchatRepo: {
      getSession: async (id: string) => rows.get(id) ?? null,
      listSessions: async (_status: string, owner?: string) =>
        [...rows.values()].filter((chat) => !owner || chat.ownerKey === owner),
    },
    tasks: { repo: { listForConciergeChat: async () => [] } },
    describeApp: async () => ({
      name: "Notes",
      description: "Keeps notes.",
      agents: [],
      skills: [],
      actions: [],
      sourceFolder: "apps/notes",
    }),
  } as unknown as ConciergeDeps);
}

describe("a visitor chat, the Concierge chat of a visitor of a shared app", () => {
  it("is a Concierge chat", () => {
    expect(isConciergeChat(VISITOR_CHAT)).toBe(true);
  });

  it("names its owner as a visitor of the app, and its app without where its source is", async () => {
    const header = await service().turnHeader({
      id: VISITOR_CHAT.id,
      name: "Notes",
      main: false,
      appId: "notes",
    });
    expect(header).toContain('<concierge_owner role="app-visitor"/>');
    expect(header).toContain("<app_context>");
    expect(header).not.toContain("Source folder");
  });

  it("takes no turn but its visitor's messages, and none moves to another chat", async () => {
    await expect(
      service().resolveTurn({
        agentName: CONCIERGE_AGENT_ID,
        sessionId: "",
        channel: "webchat",
        threadId: VISITOR_CHAT.id,
        prompt: "<task_events/>",
      }),
    ).rejects.toThrow("takes only its visitor's messages");
  });

  it("is no member's own chat: no settings, badge, tasks or pushes go by it", async () => {
    const s = service();
    expect(await s.ownerOfConciergeChat(VISITOR_CHAT.id)).toBeNull();
    expect(await s.ownerOfTopicChat(VISITOR_CHAT.id)).toBeNull();
    expect(await s.ownerOfLiveChat(VISITOR_CHAT.id)).toBeNull();
    expect(await s.ownerOfConciergeChat(TOPIC.id)).toBe(OWNER);
    // Its turns still name their visitor, whose header they open with.
    expect(await s.ownerOfChat(VISITOR_CHAT.id)).toBe(OWNER);
  });

  it("stays out of the chat list of a member who was a visitor once", async () => {
    const ids = (await service().listChatRows(OWNER)).map((row) => row.id);
    expect(ids).toEqual([MAIN.id, TOPIC.id]);
  });
});

it("All topics keeps only the caller's main and app main chats", async () => {
  const other = "visitor:other";
  const ownApp = { ...TOPIC, id: appMainChatIdOf(OWNER, "notes"), appId: "notes" };
  const otherMain = { ...TOPIC, id: mainChatIdOf(other), ownerKey: other };
  const otherTopic = { ...TOPIC, id: "other-topic", ownerKey: other };
  const otherApp = {
    ...TOPIC,
    id: appMainChatIdOf(other, "notes"),
    ownerKey: other,
    appId: "notes",
  };
  const s = service([ownApp, otherMain, otherTopic, otherApp]);
  expect((await s.listChatRows(OWNER, true)).map((row) => row.id)).toEqual([
    MAIN.id,
    TOPIC.id,
    ownApp.id,
    otherTopic.id,
  ]);
  expect((await s.listChatRows(OWNER)).map((row) => row.id)).toEqual([
    MAIN.id,
    TOPIC.id,
    ownApp.id,
  ]);
  // The archived ones too.
  expect((await s.listArchivedTopicChatRows(OWNER, true)).map((row) => row.id)).toEqual([
    TOPIC.id,
    ownApp.id,
    otherTopic.id,
  ]);
});
