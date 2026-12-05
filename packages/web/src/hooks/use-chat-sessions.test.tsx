// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { listSessions, readSession } from "@/lib/chat-api";
import type { ChatSession } from "@/lib/chat-types";
import { emitSessionsChanged } from "@/lib/session-events";
import { markConciergeChatReadInCache } from "./use-concierge";
import {
  markChatSessionReadInCache,
  refreshChatSessionRow,
  useChatSession,
  useChatSessions,
} from "./use-chat-sessions";

rs.mock("@/lib/chat-api", () => ({ listSessions: rs.fn(), readSession: rs.fn() }));

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("useChatSessions", () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rs.mocked(listSessions).mockReset();
    rs.mocked(listSessions).mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    client.clear();
  });

  it("reuses the list for a remount, and does not refetch it when the tab comes back", async () => {
    const wrapper = wrapperFor(client);
    const first = renderHook(() => useChatSessions("active", "all"), { wrapper });
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1));
    first.unmount();
    renderHook(() => useChatSessions("active", "all"), { wrapper });
    // React Query reads focus from `visibilitychange` on the window.
    act(() => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it("reads one chat from the sidebar's list, fetching every chat only when no list holds it", async () => {
    const chat = (id: string) => ({ id, name: id }) as never;
    rs.mocked(listSessions).mockImplementation(async (status) =>
      status === "active" ? [chat("open")] : [chat("open"), chat("archived")],
    );
    const wrapper = wrapperFor(client);
    renderHook(() => useChatSessions("active", "all"), { wrapper });
    const cards = [0, 1, 2].map(() => renderHook(() => useChatSession("open"), { wrapper }));
    await waitFor(() => expect(cards[0]?.result.current.session).toMatchObject({ id: "open" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rs.mocked(listSessions).mock.calls.map((call) => call[0])).toEqual(["active"]);

    const archived = renderHook(() => useChatSession("archived"), { wrapper });
    await waitFor(() => expect(archived.result.current.session).toMatchObject({ id: "archived" }));
    expect(rs.mocked(listSessions).mock.calls.map((call) => call[0])).toEqual(["active", "all"]);
  });

  it("reads its own list once the sidebar's is no longer on screen, as that one goes stale", async () => {
    rs.mocked(listSessions).mockImplementation(async () => [
      { id: "open", name: "open", awaitingGuardian: true } as never,
    ]);
    const wrapper = wrapperFor(client);
    const sidebar = renderHook(() => useChatSessions("active", "all"), { wrapper });
    const card = renderHook(() => useChatSession("open"), { wrapper });
    await waitFor(() => expect(card.result.current.session).toMatchObject({ id: "open" }));
    expect(rs.mocked(listSessions).mock.calls.map((call) => call[0])).toEqual(["active"]);

    sidebar.unmount();
    await waitFor(() =>
      expect(rs.mocked(listSessions).mock.calls.map((call) => call[0])).toEqual(["active", "all"]),
    );
    // An event now refetches the card's own list, which it reads.
    rs.mocked(listSessions).mockImplementation(async () => [
      { id: "open", name: "open", awaitingGuardian: false } as never,
    ]);
    act(() => emitSessionsChanged());
    await waitFor(() =>
      expect(card.result.current.session).toMatchObject({ awaitingGuardian: false }),
    );
  });

  it("keeps a read mark that a list read already on its way would undo, and reads it again", async () => {
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      return { promise: new Promise<T>((r) => (resolve = r)), resolve: (v: T) => resolve(v) };
    };
    const wrapper = wrapperFor(client);
    // The chat list, read once; its next read is on its way, from before the read mark.
    rs.mocked(listSessions).mockResolvedValueOnce([{ id: "c", unread: true } as never]);
    const sidebar = renderHook(() => useChatSessions("active", "all"), { wrapper });
    await waitFor(() => expect(sidebar.result.current.sessions).toHaveLength(1));
    const lateList = deferred<never[]>();
    rs.mocked(listSessions).mockReturnValueOnce(lateList.promise);
    rs.mocked(listSessions).mockResolvedValue([{ id: "c", unread: false } as never]);
    void sidebar.result.current.refetch();
    // The Concierge's list, the same.
    const lateChats = deferred<unknown>();
    client.setQueryData(["concierge-chats"], { chats: [{ id: "c", unread: 2 }] });
    let chatsReads = 0;
    void client.fetchQuery({
      queryKey: ["concierge-chats"],
      queryFn: () => {
        chatsReads += 1;
        return lateChats.promise;
      },
    });

    await act(async () => {
      await markChatSessionReadInCache(client, "c");
      await markConciergeChatReadInCache(client, "c");
    });
    // The late answers, from before the mark, land now.
    lateList.resolve([{ id: "c", unread: true } as never]);
    lateChats.resolve({ chats: [{ id: "c", unread: 2 }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sidebar.result.current.sessions?.[0]).toMatchObject({ unread: false });
    expect(
      client.getQueryData<{ chats: { unread: number }[] }>(["concierge-chats"])?.chats[0]?.unread,
    ).toBe(0);
    // The cancelled list read was read again, after the mark.
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(3));
    expect(chatsReads).toBe(1);
  });

  it("refetches once when many consumers share one sessions-changed event", async () => {
    const wrapper = wrapperFor(client);
    for (let i = 0; i < 12; i += 1) renderHook(() => useChatSessions("all", "all"), { wrapper });
    renderHook(() => useChatSessions("active", "all"), { wrapper });
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    rs.mocked(listSessions).mockClear();

    act(() => emitSessionsChanged());

    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listSessions).toHaveBeenCalledTimes(2);
    expect(rs.mocked(listSessions).mock.calls.map((call) => call.slice(0, 2))).toEqual(
      expect.arrayContaining([
        ["all", "all"],
        ["active", "all"],
      ]),
    );
  });

  it("shares one invalidation between events fired in the same tick", async () => {
    const wrapper = wrapperFor(client);
    renderHook(() => useChatSessions("active", "all"), { wrapper });
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1));

    act(() => {
      emitSessionsChanged();
      emitSessionsChanged();
      emitSessionsChanged();
    });

    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listSessions).toHaveBeenCalledTimes(2);
  });

  it("stops listening once the last consumer unmounts", async () => {
    const wrapper = wrapperFor(client);
    const first = renderHook(() => useChatSessions("active", "all"), { wrapper });
    const second = renderHook(() => useChatSessions("all", "all"), { wrapper });
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
    first.unmount();
    second.unmount();
    rs.mocked(listSessions).mockClear();

    act(() => emitSessionsChanged());
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(listSessions).not.toHaveBeenCalled();
  });

  it("passes an abort signal so a superseded request can be cancelled", async () => {
    renderHook(() => useChatSessions("active", "all"), { wrapper: wrapperFor(client) });

    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(1));

    expect(rs.mocked(listSessions).mock.calls[0]?.[2]).toBeInstanceOf(AbortSignal);
  });
});

describe("refreshChatSessionRow", () => {
  let client: QueryClient;
  const row = (id: string, state: Partial<ChatSession> = {}) =>
    ({ id, name: id, unread: false, ...state }) as ChatSession;
  const listed = (status: string, scope: string) =>
    client.getQueryData<ChatSession[]>(["chat-sessions", status, scope]);

  beforeEach(async () => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rs.mocked(listSessions).mockReset();
    rs.mocked(readSession).mockReset();
    rs.mocked(listSessions).mockImplementation(async (status) =>
      status === "active" ? [row("a")] : [row("a"), row("b")],
    );
    const wrapper = wrapperFor(client);
    renderHook(() => useChatSessions("active", "all"), { wrapper });
    renderHook(() => useChatSessions("all", "all"), { wrapper });
    await waitFor(() => expect(listed("all", "all")).toHaveLength(2));
    await waitFor(() => expect(listed("active", "all")).toHaveLength(1));
    rs.mocked(listSessions).mockClear();
  });

  afterEach(() => {
    cleanup();
    client.clear();
  });

  it("reads a chat's row alone into every list that holds it, once for calls that come together", async () => {
    rs.mocked(readSession).mockResolvedValue({
      ...row("a", { unread: true, awaitingGuardian: true, lastTurnFailed: false, running: false }),
      taskOf: { conciergeChatId: "concierge", conciergeChatName: "Chat", main: true },
    });
    await expect(
      Promise.all([refreshChatSessionRow(client, "a"), refreshChatSessionRow(client, "a")]),
    ).resolves.toEqual([true, true]);
    expect(readSession).toHaveBeenCalledTimes(1);
    for (const list of [listed("active", "all"), listed("all", "all")]) {
      expect(list?.find((chat) => chat.id === "a")).toEqual(
        row("a", { unread: true, awaitingGuardian: true, lastTurnFailed: false, running: false }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listSessions).not.toHaveBeenCalled();
  });

  it("keeps a read mark made while the row was in flight", async () => {
    let answer!: (row: ChatSession) => void;
    rs.mocked(readSession).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    client.setQueryData(["chat-sessions", "active", "all"], [row("a", { unread: true })]);
    const read = refreshChatSessionRow(client, "a");
    await waitFor(() => expect(readSession).toHaveBeenCalledTimes(1));
    await markChatSessionReadInCache(client, "a");
    answer(row("a", { unread: true, awaitingGuardian: true }));
    await expect(read).resolves.toBe(true);
    expect(listed("active", "all")?.[0]).toMatchObject({ unread: false, awaitingGuardian: true });
  });

  it("leaves a list asked for after the row was", async () => {
    let answer!: (row: ChatSession) => void;
    rs.mocked(readSession).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const read = refreshChatSessionRow(client, "a");
    await waitFor(() => expect(readSession).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A reconnect's refetch lands first, with the task's end in it.
    rs.mocked(listSessions).mockResolvedValue([row("a", { awaitingGuardian: false })]);
    await client.refetchQueries({ queryKey: ["chat-sessions", "active", "all"] });
    answer(row("a", { awaitingGuardian: true }));
    await expect(read).resolves.toBe(true);
    expect(listed("active", "all")?.[0]).toMatchObject({ awaitingGuardian: false });
    // The list asked for before the row takes it.
    expect(listed("all", "all")?.[0]).toMatchObject({ awaitingGuardian: true });
  });

  it("keeps the row when a list asked for before it lands after it", async () => {
    const lands: Array<(rows: ChatSession[]) => void> = [];
    rs.mocked(listSessions).mockImplementation(
      () =>
        new Promise((resolve) => {
          lands.push(resolve);
        }),
    );
    // A list read still in flight from before the turn ended.
    void client.refetchQueries({ queryKey: ["chat-sessions", "active", "all"] });
    await waitFor(() => expect(lands).toHaveLength(1));
    rs.mocked(readSession).mockResolvedValue(row("a", { awaitingGuardian: true }));
    await expect(refreshChatSessionRow(client, "a")).resolves.toBe(true);
    lands[0]?.([row("a", { awaitingGuardian: false }), row("new")]);
    await waitFor(() => expect(listed("active", "all")).toHaveLength(2));
    // The list's other rows land; the chat read since keeps its row, and no list is read again.
    expect(listed("active", "all")?.[0]).toMatchObject({ awaitingGuardian: true });
    expect(lands).toHaveLength(1);
  });

  it("keeps a read mark made after a list was asked for", async () => {
    const lands: Array<(rows: ChatSession[]) => void> = [];
    rs.mocked(listSessions).mockImplementation(
      () =>
        new Promise((resolve) => {
          lands.push(resolve);
        }),
    );
    client.setQueryData(["chat-sessions", "active", "all"], [row("a", { unread: true })]);
    void client.refetchQueries({ queryKey: ["chat-sessions", "active", "all"] });
    await waitFor(() => expect(lands).toHaveLength(1));
    await markChatSessionReadInCache(client, "a");
    // The first answer, asked before the mark, says the chat is unread.
    lands[0]?.([row("a", { unread: true, awaitingGuardian: true })]);
    lands[1]?.([row("a", { unread: false, awaitingGuardian: true })]);
    await waitFor(() =>
      expect(listed("active", "all")?.[0]).toMatchObject({ awaitingGuardian: true }),
    );
    expect(listed("active", "all")?.[0]).toMatchObject({ unread: false });
  });

  it.each([
    ["a chat no list holds", "c", row("c", { awaitingGuardian: false })],
    ["a chat that is gone", "a", null],
    ["a server older than the row's list state", "a", row("a", { unread: true })],
    ["a chat archived meanwhile", "a", row("a", { awaitingGuardian: false, archivedAt: "x" })],
  ])("reads the lists again for %s", async (_, id, answer) => {
    rs.mocked(readSession).mockResolvedValue(answer);
    await expect(refreshChatSessionRow(client, id)).resolves.toBe(false);
    await waitFor(() => expect(listSessions).toHaveBeenCalledTimes(2));
  });
});
