import { describe, expect, it } from "@rstest/core";
import { mainChatIdOf } from "./main-chat.js";
import { inOwnersChatPanel } from "./tasks.js";

// A chat on a connection's Tasks panel lists every task started there,
// whichever member's message started it (docs/domains/chats.md#chat-on-a-connection).
describe("a chat's Tasks panel", () => {
  const channel = { id: "channel:discord_app:301", onConnection: true as const };
  const topic = { id: "topic-1" };

  it("lists a member's task in the chat on a connection it was started in", () => {
    expect(inOwnersChatPanel("visitor:acct-ann", channel, channel.id, "guardian")).toBe(true);
    expect(inOwnersChatPanel("guardian", channel, channel.id, "guardian")).toBe(true);
  });

  it("keeps another owner's task out of a topic chat and of the main chat", () => {
    expect(inOwnersChatPanel("visitor:acct-ann", topic, topic.id, "guardian")).toBe(false);
    expect(
      inOwnersChatPanel("visitor:acct-ann", channel, mainChatIdOf("guardian"), "guardian"),
    ).toBe(false);
    expect(inOwnersChatPanel("guardian", channel, mainChatIdOf("guardian"), "guardian")).toBe(true);
  });
});
