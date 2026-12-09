import { describe, expect, it } from "@rstest/core";
import { sessionOpeningFor, talkerChannelSurface } from "./session-opening.js";

describe("talkerChannelSurface", () => {
  it("reads an omitted fact as a messaging channel's", () => {
    expect(talkerChannelSurface({})).toEqual({ interactiveCards: false, promptContext: true });
  });

  it("keeps the facts a talker declares", () => {
    expect(talkerChannelSurface({ interactiveCards: true, promptContext: false })).toEqual({
      interactiveCards: true,
      promptContext: false,
    });
  });
});

describe("sessionOpeningFor", () => {
  const surfaces = (channel: string) =>
    channel === "webchat"
      ? { interactiveCards: true, promptContext: false }
      : channel === "telegram"
        ? { interactiveCards: false, promptContext: true }
        : null;
  const openingFor = sessionOpeningFor({ channelSurface: surfaces });

  it("states a web chat's session shows cards, faces the guardian, and carries its channel", async () => {
    expect(await openingFor("webchat:chat-1", { channel: "webchat", threadId: "chat-1" })).toEqual({
      drawsCards: true,
      takesWakeUps: true,
      toolEnv: { ROME_CHANNEL: "webchat", ROME_CHAT_ID: "chat-1" },
      spanAttributes: { "channel.name": "webchat" },
    });
  });

  it("keeps concurrent chat environments separate and explicitly clears a chatless opener", async () => {
    const openings = await Promise.all([
      openingFor("telegram:123", {
        channel: "telegram",
        threadId: "123",
        romeSessionId: "member-chat",
      }),
      openingFor("webchat:fallback", {
        channel: "webchat",
        threadId: "fallback",
        romeSessionId: "named-chat",
      }),
      openingFor("action:key"),
    ]);
    expect(openings.map(({ toolEnv }) => toolEnv.ROME_CHAT_ID)).toEqual([
      "member-chat",
      "named-chat",
      undefined,
    ]);
    expect(Object.hasOwn(openings[2]!.toolEnv, "ROME_CHAT_ID")).toBe(true);
  });

  it("takes cards from the opener's channel and the rest from the key", async () => {
    const opening = await openingFor("telegram:42", { channel: "webchat", threadId: "chat-1" });
    expect(opening.drawsCards).toBe(true);
    expect(opening.toolEnv).toEqual({ ROME_CHANNEL: "telegram" });
  });

  it("states nothing a keyless or unknown conversation would need", async () => {
    expect(await openingFor("worker:3b1f")).toEqual({
      drawsCards: false,
      takesWakeUps: false,
      toolEnv: { ROME_CHANNEL: "worker" },
      spanAttributes: { "channel.name": "worker" },
    });
    expect(await openingFor("")).toEqual({
      drawsCards: false,
      takesWakeUps: false,
      toolEnv: { ROME_CHANNEL: undefined },
      spanAttributes: {},
    });
  });
});
