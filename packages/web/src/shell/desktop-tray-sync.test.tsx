// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import "@/i18n";
import { DesktopTraySync } from "./desktop-tray";

const realFetch = globalThis.fetch;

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
      });
    });
    expect(setChats).toHaveBeenCalledTimes(1);
    expect(setChats).toHaveBeenCalledWith([
      expect.objectContaining({ id: "main", main: true, unread: 2 }),
    ]);
  });
});
