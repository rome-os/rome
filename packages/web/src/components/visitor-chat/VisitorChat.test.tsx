// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "@/hooks/use-theme";
import i18n from "@/i18n";
import { VisitorChatPage } from "./VisitorChat";

beforeAll(async () => {
  await i18n.changeLanguage("en");
  // jsdom has no matchMedia: a wide screen with a mouse, which opens the side
  // pane and sends on Enter.
  window.matchMedia ??= ((query: string) => ({
    matches: query.includes("min-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const REPLY = {
  id: "m2",
  sessionId: "app-visitor-1",
  turnId: "t1",
  role: "assistant",
  content: JSON.stringify([{ type: "text", content: "It turns photos into paintings." }]),
  createdAt: "2026-12-13T10:00:01.000Z",
};

let messages: unknown[];
let sent: unknown[];

beforeEach(() => {
  messages = [];
  sent = [];
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/visitor-chat/notes/open") {
        return Response.json({ chatId: "app-visitor-1", name: "Notes" });
      }
      if (url === "/api/visitor-chat/notes/messages") return Response.json({ messages, turns: [] });
      if (url === "/api/visitor-chat/notes/turns" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        sent.push(body);
        messages = [
          {
            id: body.inputId,
            sessionId: "app-visitor-1",
            turnId: "t1",
            role: "user",
            content: JSON.stringify([{ type: "text", content: body.text }]),
            createdAt: "2026-12-13T10:00:00.000Z",
          },
          REPLY,
        ];
        return Response.json({ turnId: "t1", disposition: "started" });
      }
      if (url === "/api/visitor-chat/notes/turns/t1/stream") {
        return new Response('event: done\ndata: {"success":true}\n\n', {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

function renderPage({ signedIn }: { signedIn: boolean }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter>
          <VisitorChatPage
            appId="notes"
            appName="Notes"
            iconUrl={null}
            signedIn={signedIn}
            chatOpen
            onCloseChat={() => {}}
            app={<div data-testid="app">the app</div>}
            chatButton={null}
          />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("a visitor chat", () => {
  it("offers the sign-in where the box would be to someone not signed in", () => {
    renderPage({ signedIn: false });
    expect(screen.getByText("What should we do with Notes?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in with Rome Cloud" })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByTestId("app")).toBeTruthy();
  });

  it("sends text and shows the reply once the turn ends", async () => {
    renderPage({ signedIn: true });
    const box = await screen.findByRole("textbox");
    await userEvent.type(box, "What does this app do?{Enter}");

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      text: "What does this app do?",
      workspace: { apps: [{ appId: "notes" }] },
    });
    expect(await screen.findByText("It turns photos into paintings.")).toBeTruthy();
  });

  it("has no attachments or voice call, and an app tab that does not close", async () => {
    renderPage({ signedIn: true });
    await screen.findByRole("textbox");
    expect(screen.queryByRole("button", { name: "Add files or change the model" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Voice conversation" })).toBeNull();
    expect(screen.queryByRole("button", { name: /close notes/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Hide apps" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show Notes only" })).toBeTruthy();
  });
});
