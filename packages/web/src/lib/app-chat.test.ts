import { describe, expect, it } from "@rstest/core";
import { appMainChatTarget, appTabAt, newAppChatTarget } from "./app-chat";

describe("newAppChatTarget", () => {
  it("opens a blank topic chat with the app picked and beside it", () => {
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

describe("appMainChatTarget", () => {
  const page = "/apps/weather/week/next?city=Paris";
  const tab = { type: "app", appId: "weather", route: "week/next", params: { city: "Paris" } };

  it("opens the app main chat with the app beside it, at the page it came from", () => {
    expect(appMainChatTarget({ id: "concierge-app-1" }, "weather", page)).toEqual({
      to: "/chat/concierge-app-1",
      state: { widgets: [tab] },
    });
    expect(appMainChatTarget({ id: "concierge-app-1" }, "weather")).toEqual({
      to: "/chat/concierge-app-1",
      state: { widgets: [{ type: "app", appId: "weather" }] },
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
