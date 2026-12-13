// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { CONCIERGE_CHATS_QUERY_KEY, markConciergeChatReadInCache } from "@/hooks/use-concierge";
import i18n from "@/i18n";
import { DesktopTraySync } from "./desktop-tray";

const realFetch = globalThis.fetch;

// useTranslation suspends the component until the language has loaded.
beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
});

describe("DesktopTraySync", () => {
  it("sends nothing until the chats load, then sends them", async () => {
    // Requests never answer: the test hands the chats to the cache itself.
    globalThis.fetch = rs.fn(() => new Promise<Response>(() => {})) as typeof fetch;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const setChats = rs.fn(async () => {});
    render(
      <QueryClientProvider client={queryClient}>
        <DesktopTraySync tray={{ setChats }} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(setChats).not.toHaveBeenCalled();

    await act(async () => {
      queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, {
        chats: [{ id: "main", name: "", main: true, unread: 2 }],
        unreadTotal: 2,
      });
    });
    await waitFor(() => expect(setChats).toHaveBeenCalledTimes(1));
    expect(setChats).toHaveBeenCalledWith(
      [expect.objectContaining({ id: "main", main: true, unread: 2 })],
      2,
    );
  });

  it("lowers the server's total by a chat read here, and leaves a total it never got out", async () => {
    globalThis.fetch = rs.fn(() => new Promise<Response>(() => {})) as typeof fetch;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const setChats = rs.fn(async (..._args: unknown[]) => {});
    // Held before the list mounts, so no read of it is on its way.
    queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, {
      chats: [
        { id: "main", name: "", main: true, unread: 2 },
        { id: "topic", name: "Trip", main: false, unread: 5 },
      ],
      // Counted on the server a moment later than the rows: one more came in.
      unreadTotal: 8,
    });
    render(
      <QueryClientProvider client={queryClient}>
        <DesktopTraySync tray={{ setChats }} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(setChats).toHaveBeenCalledTimes(1));
    expect(setChats.mock.calls[0]?.[1]).toBe(8);
    await act(async () => {
      await markConciergeChatReadInCache(queryClient, "topic");
    });
    await waitFor(() => expect(setChats).toHaveBeenCalledTimes(2));
    expect(setChats.mock.calls[1]?.[1]).toBe(3);

    // From a server before the total, nothing is made up.
    await act(async () => {
      queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, {
        chats: [{ id: "main", name: "", main: true, unread: 2 }],
      });
    });
    await act(async () => {
      await markConciergeChatReadInCache(queryClient, "main");
    });
    expect(queryClient.getQueryData(CONCIERGE_CHATS_QUERY_KEY)).toEqual({
      chats: [{ id: "main", name: "", main: true, unread: 0 }],
    });
    await waitFor(() =>
      expect(setChats.mock.calls.at(-1)?.[0]).toEqual([
        expect.objectContaining({ id: "main", unread: 0 }),
      ]),
    );
    expect(setChats.mock.calls.at(-1)?.[1]).toBeUndefined();
  });
});
