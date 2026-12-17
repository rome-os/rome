import { describe, expect, it } from "@rstest/core";
import { chatKindOf } from "./chat-kind.js";
import { appMainChatIdOf, mainChatIdOf } from "./main-chat.js";

describe("chatKindOf", () => {
  const concierge = { agentName: "core:concierge" };

  it("tells every owner's main chat from their topic chats", () => {
    expect(chatKindOf({ id: "concierge", ...concierge })).toBe("main");
    // The guardian's main chat from before its agent was recorded.
    expect(chatKindOf({ id: "concierge", agentName: null })).toBe("main");
    const member = "visitor:acct-ann";
    expect(chatKindOf({ id: mainChatIdOf(member), ownerKey: member, ...concierge })).toBe("main");
    // Another owner's main chat id is a topic chat's for no one.
    expect(chatKindOf({ id: mainChatIdOf(member), ...concierge })).toBe("topic");
    expect(chatKindOf({ id: "topic-1", ownerKey: member, ...concierge })).toBe("topic");
    expect(chatKindOf({ id: "topic-2", agentName: "concierge" })).toBe("topic");
  });

  it("counts an app main chat and a fork of a Concierge chat as topic chats", () => {
    const appMain = appMainChatIdOf("guardian", "notes");
    expect(chatKindOf({ id: appMain, ...concierge })).toBe("topic");
    expect(chatKindOf({ id: "fork-1", parentSessionId: "topic-1", ...concierge })).toBe("topic");
  });

  it("counts a chat on a connection as a topic chat, whatever its agent or thread", () => {
    expect(chatKindOf({ id: "ch1", type: "channel", agentName: "main" })).toBe("topic");
    expect(
      chatKindOf({ id: "ch2", type: "channel", agentName: "main", parentSessionId: "ch1" }),
    ).toBe("topic");
    // A dashboard chat reads its kind as `webchat`.
    expect(chatKindOf({ id: "c3", type: "webchat", agentName: null })).toBe("common");
  });

  it("tells task, visitor, fork and common chats apart", () => {
    expect(chatKindOf({ id: "t1", ...concierge, triggerKind: "concierge" })).toBe("task");
    expect(chatKindOf({ id: "t2", agentName: null, triggerKind: "concierge" })).toBe("task");
    expect(chatKindOf({ id: "v1", agentName: "core:app-visitor" })).toBe("visitor");
    expect(chatKindOf({ id: "f1", agentName: null, parentSessionId: "c1" })).toBe("fork");
    expect(chatKindOf({ id: "c1", agentName: null })).toBe("common");
    expect(chatKindOf({ id: "c2", agentName: "coding:coding" })).toBe("common");
  });
});
