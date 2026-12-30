// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import { CHAT_SESSIONS_CHANGED_EVENT } from "@/lib/session-events";
import { AppChatButton } from "./app-chat-button";

function LocationProbe() {
  const location = useLocation();
  return (
    <div data-testid="location">
      {JSON.stringify({ pathname: location.pathname, state: location.state })}
    </div>
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

describe("AppChatButton", () => {
  it("opens the app's app main chat with the app beside it at the page it was on", async () => {
    const posted: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) === "/api/concierge/chats" && init?.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return Response.json({
          id: "concierge-app-1",
          name: "Weather",
          main: false,
          appId: "weather",
          appMain: true,
          unread: 0,
        });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch);
    // An open that unarchives the chat on screen has it read its state again.
    const changed = rs.fn();
    window.addEventListener(CHAT_SESSIONS_CHANGED_EVENT, changed, { once: true });
    const queryClient = new QueryClient();
    queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, {
      chats: [{ id: "concierge", name: "Main chat", main: true, unread: 0 }],
    });
    // What the chat list holds when the page opens: the new chat is in it.
    let listedOnOpen: unknown;
    function ListedProbe() {
      const location = useLocation();
      if (location.pathname.startsWith("/chat/") && listedOnOpen === undefined) {
        listedOnOpen = (
          queryClient.getQueryData(CONCIERGE_CHATS_QUERY_KEY) as { chats: { id: string }[] }
        ).chats.map((chat) => chat.id);
      }
      return null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/apps/weather/week?city=Paris"]}>
          <AppChatButton appId="weather" appName="Weather" besideActions />
          <LocationProbe />
          <ListedProbe />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Chat with Weather" }));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe(
        JSON.stringify({
          pathname: "/chat/concierge-app-1",
          state: {
            widgets: [{ type: "app", appId: "weather", route: "week", params: { city: "Paris" } }],
          },
        }),
      ),
    );
    expect(posted).toEqual([{ appId: "weather", main: true }]);
    expect(changed).toHaveBeenCalledTimes(1);
    // Listed before the page opened, so the page knows it is the app's chat.
    expect(listedOnOpen).toEqual(["concierge", "concierge-app-1"]);
  });
});
