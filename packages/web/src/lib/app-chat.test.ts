import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { describe, expect, it } from "@rstest/core";
import { appChatTarget, appChatsOf, appTabAt, newAppChatTarget } from "./app-chat";

const chat = (id: string, appId: string | undefined, activityAt?: string): ConciergeChatDto => ({
  id,
  name: id,
  main: false,
  unread: 0,
  ...(appId ? { appId } : {}),
  ...(activityAt ? { activityAt } : {}),
});

describe("appChatsOf", () => {
  it("lists one app's chats, the one with the latest message first", () => {
    const chats = [
      { ...chat("main", "weather", "2029-01-03T00:00:00Z"), main: true },
      chat("old", "weather", "2029-01-01T00:00:00Z"),
      chat("other", "notes", "2029-01-04T00:00:00Z"),
      chat("plain", undefined, "2029-01-05T00:00:00Z"),
      chat("new", "weather", "2029-01-02T00:00:00Z"),
      chat("unknown", "weather"),
    ];
    expect(appChatsOf(chats, "weather").map((c) => c.id)).toEqual(["new", "old", "unknown"]);
  });
});

describe("appChatTarget", () => {
  it("opens the chat, with the message to send once it opens", () => {
    expect(appChatTarget("weather", "c1", "Rain tomorrow?")).toEqual({
      to: "/chat/c1",
      state: { appChatSend: "Rain tomorrow?" },
    });
    expect(appChatTarget("weather", "c1")).toEqual({ to: "/chat/c1", state: {} });
  });

  it("opens a blank topic chat with the app beside it when there is no chat", () => {
    expect(appChatTarget("weather", null, "Hi")).toEqual(newAppChatTarget("weather", "Hi"));
    expect(newAppChatTarget("weather")).toEqual({
      to: "/chat",
      state: {
        conciergeTopic: true,
        appChat: "weather",
        widgets: [{ type: "app", appId: "weather" }],
      },
    });
  });
});

describe("a message handed over from a page of the app", () => {
  const page = "/apps/weather/week/next?city=Paris";
  const tab = { type: "app", appId: "weather", route: "week/next", params: { city: "Paris" } };

  it("opens the app's tab at that page and is sent with it", () => {
    expect(appChatTarget("weather", "c1", "Rain here?", page)).toEqual({
      to: "/chat/c1",
      state: { appChatSend: "Rain here?", appChatPage: page, widgets: [tab] },
    });
    expect(appChatTarget("weather", null, "Rain here?", page)).toEqual({
      to: "/chat",
      state: {
        conciergeTopic: true,
        appChat: "weather",
        appChatSend: "Rain here?",
        appChatPage: page,
        widgets: [tab],
      },
    });
  });

  it("names the app's tab at a page of the app only, its home page otherwise", () => {
    expect(appTabAt("weather", page)).toEqual(tab);
    expect(appTabAt("weather", "/apps/weather")).toEqual({ type: "app", appId: "weather" });
    expect(appTabAt("weather", "/apps/weather/caf%C3%A9")).toEqual({
      type: "app",
      appId: "weather",
      route: "café",
    });
    expect(appTabAt("weather", "/apps/weatherly/week")).toEqual({ type: "app", appId: "weather" });
    expect(appTabAt("weather", "/apps/weather/%E0%A4%A")).toEqual({
      type: "app",
      appId: "weather",
    });
    expect(appTabAt("weather")).toEqual({ type: "app", appId: "weather" });
  });
});
