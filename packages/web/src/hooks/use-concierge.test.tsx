// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  CONCIERGE_SESSION_QUERY_KEY,
  markConciergeChatReadInCache,
  useConciergeChat,
  useConciergeName,
  useTopicChats,
} from "./use-concierge";

function Name() {
  return <output>{useConciergeName()}</output>;
}

function renderName(settings: Record<string, unknown>) {
  rs.spyOn(globalThis, "fetch").mockImplementation((async () =>
    Response.json(settings)) as typeof fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Name />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

describe("useConciergeChat", () => {
  function Main() {
    const main = useConciergeChat();
    return <output>{`${main.chatId ?? "none"} ${main.failed ? "failed" : "ok"}`}</output>;
  }

  it("keeps the loaded main chat when a later refetch fails", async () => {
    let fail = false;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      if (String(input) !== "/api/concierge/session") return new Response(null, { status: 204 });
      return fail
        ? Response.json({ error: "down" }, { status: 500 })
        : Response.json({ id: "concierge", unread: 0 });
    }) as typeof fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Main />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("concierge ok")).toBeTruthy();

    fail = true;
    await act(() => client.refetchQueries({ queryKey: CONCIERGE_SESSION_QUERY_KEY }));
    await waitFor(() =>
      expect(client.getQueryState(CONCIERGE_SESSION_QUERY_KEY)?.status).toBe("error"),
    );
    expect(screen.getByRole("status").textContent).toBe("concierge ok");
  });

  it("fails when the first load fails", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async () =>
      Response.json({ error: "down" }, { status: 500 })) as typeof fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Main />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("none failed")).toBeTruthy();
  });
});

describe("markConciergeChatReadInCache", () => {
  function Topics() {
    const chats = useTopicChats("active");
    return (
      <output>
        {chats
          .map((chat) => `${chat.id}:${chat.unread}:${chat.older ? "older" : "current"}`)
          .join(" ")}
      </output>
    );
  }

  it("reads the list again after a topic chat outside Older is read, and only then", async () => {
    let reads = 0;
    const listed = [
      { id: "main", name: "", main: true, unread: 0 },
      { id: "pinned", name: "", unread: 1, pinnedAt: "2026-12-01T00:00:00.000Z" },
      { id: "stale", name: "", unread: 3 },
      { id: "old", name: "", unread: 0, older: true },
    ];
    rs.spyOn(globalThis, "fetch").mockImplementation((async () => {
      reads += 1;
      return Response.json({ chats: listed });
    }) as typeof fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Topics />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("pinned:1:current stale:3:current old:0:older")).toBeTruthy();

    // A pinned chat never goes into Older, so its read is kept in this tab.
    await act(() => markConciergeChatReadInCache(client, "pinned"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(1);

    // The server now puts the read week-old chat into Older.
    listed[1] = { ...listed[1], unread: 0 };
    listed[2] = { id: "stale", name: "", unread: 0, older: true };
    await act(() => markConciergeChatReadInCache(client, "stale"));
    expect(await screen.findByText("pinned:0:current stale:0:older old:0:older")).toBeTruthy();
    expect(reads).toBe(2);
  });
});

describe("useConciergeName", () => {
  it("is the trimmed agent name the guardian chose", async () => {
    renderName({ agentName: "  Milo " });
    expect(await screen.findByText("Milo")).toBeTruthy();
  });

  it.each([
    ["unset", {}],
    ["blank", { agentName: "   " }],
    ["not text", { agentName: 7 }],
  ])("falls back to the main agent's default name when the agent name is %s", async (_label, settings) => {
    renderName(settings);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("status").textContent).toBe("Rome");
  });
});

describe("topic list scope", () => {
  it("keeps My chats and All chats caches separate across scope and status changes", async () => {
    const requests: string[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      requests.push(url.search);
      const scope = url.searchParams.get("scope") ?? "mine";
      const status = url.searchParams.get("status") ?? "active";
      return Response.json({ chats: [{ id: scope + "-" + status, main: false }] });
    }) as typeof fetch);
    function Topics({
      scope,
      status,
    }: {
      scope: "mine" | "all";
      status: "active" | "archived" | "all";
    }) {
      return (
        <output>
          {useTopicChats(status, scope)
            .map((chat) => chat.id)
            .join(",")}
        </output>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (scope: "mine" | "all", status: "active" | "archived" | "all") => (
      <QueryClientProvider client={client}>
        <Topics scope={scope} status={status} />
      </QueryClientProvider>
    );
    const rendered = render(view("mine", "active"));
    expect(await screen.findByText("mine-active")).toBeTruthy();
    rendered.rerender(view("all", "active"));
    expect(screen.queryByText("mine-active")).toBeNull();
    expect(await screen.findByText("all-active")).toBeTruthy();
    rendered.rerender(view("all", "archived"));
    expect(await screen.findByText("all-archived")).toBeTruthy();
    rendered.rerender(view("mine", "archived"));
    expect(screen.queryByText("all-archived")).toBeNull();
    expect(await screen.findByText("mine-archived")).toBeTruthy();
    rendered.rerender(view("mine", "active"));
    expect(await screen.findByText("mine-active")).toBeTruthy();
    expect(requests).toContain("?scope=all&includeChannelChats=1");
    expect(requests).toContain("?status=archived&scope=all&includeChannelChats=1");
    expect(requests).toContain("?status=archived&scope=mine&includeChannelChats=1");
  });
});
