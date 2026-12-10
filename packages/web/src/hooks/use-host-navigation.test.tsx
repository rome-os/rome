// @rstest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatListLayout } from "@rome/api-types/chat-list-layout";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { withChatListLayout } from "@/test/chat-list-mode";
import { useHostNavigation } from "./use-host-navigation";

function Harness() {
  useHostNavigation();
  return <LocationProbe />;
}

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <div data-testid="pathname">{location.pathname}</div>
      <div data-testid="draft">{(location.state as { draft?: string } | null)?.draft ?? ""}</div>
      <div data-testid="topic">
        {String((location.state as { conciergeTopic?: boolean } | null)?.conciergeTopic ?? false)}
      </div>
    </>
  );
}

/** Renders the hook with `layout` in the settings cache, or none to read. */
function renderHarness(layout?: ChatListLayout) {
  const client = layout ? withChatListLayout(layout) : new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/apps/demo"]}>
        <Routes>
          <Route path="*" element={<Harness />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function sendNewChat(state?: Record<string, unknown>) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent("rome:host-navigate", { detail: { path: "/chat", state } }),
    );
  });
}

afterEach(() => cleanup());

describe("useHostNavigation", () => {
  it("opens an app's new chat as a topic chat, with its draft, on a Rome with Agent only", async () => {
    renderHarness("agent_only");
    sendNewChat({ draft: "Use this skill" });
    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/chat"));
    expect(screen.getByTestId("draft").textContent).toBe("Use this skill");
    expect(screen.getByTestId("topic").textContent).toBe("true");
  });

  it("opens an app's new chat as a common chat with Chat and Agent, or with no settings read", async () => {
    for (const layout of ["chat_and_agent", undefined] as const) {
      renderHarness(layout);
      sendNewChat({ draft: "Use this skill" });
      await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/chat"));
      expect(screen.getByTestId("topic").textContent).toBe("false");
      cleanup();
    }
  });

  it("handles same-origin host navigation messages from iframes", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: {
            type: "rome:host-navigate",
            detail: { path: "/chat", state: { draft: "Review this" } },
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/chat"));
    expect(screen.getByTestId("draft").textContent).toBe("Review this");
  });

  it("handles same-origin Rome session navigation messages from iframes", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: {
            type: "rome:host-navigate",
            detail: { path: "/sessions/action%3Aexec-1%3Areviewer" },
          },
        }),
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId("pathname").textContent).toBe(
        "/sessions/action%3Aexec-1%3Areviewer",
      ),
    );
  });

  it("opens the main Concierge chat from a same-origin host navigation message", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "rome:host-navigate", detail: { path: "/message" } },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/message"));
  });

  it("ignores cross-origin host navigation messages", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://example.invalid",
          data: {
            type: "rome:host-navigate",
            detail: { path: "/chat" },
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/apps/demo"));
  });

  it("ignores same-origin non-chat host navigation messages", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: {
            type: "rome:host-navigate",
            detail: { path: "/settings/connections" },
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/apps/demo"));
  });
});
