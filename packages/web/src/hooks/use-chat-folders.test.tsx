// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { useChatFolders } from "./use-chat-folders";

const rome = { kind: "project" as const, path: "rome" };
const mac = {
  kind: "device" as const,
  deviceId: "mac-1",
  deviceName: "MacBook",
  platform: "macos",
  path: "/Users/ray/code",
};

let requests: { method: string; body: unknown }[];
let stored: unknown[];

beforeEach(() => {
  requests = [];
  stored = [rome];
  rs.stubGlobal(
    "fetch",
    rs.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init?.method ?? "GET", body });
      if (body?.addWorkingFolders) stored = [...stored, mac];
      return Response.json({ name: "Main chat", workingFolders: stored });
    }),
  );
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

describe("useChatFolders", () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {children}
    </QueryClientProvider>
  );

  it("is nothing without a chat", () => {
    const { result } = renderHook(() => useChatFolders(null, false), { wrapper });
    expect(result.current).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("saves an added folder as an addition, so a folder added meanwhile stays", async () => {
    const { result } = renderHook(() => useChatFolders("concierge", false), { wrapper });
    await waitFor(() => expect(result.current?.folders).toEqual([rome]));
    act(() => result.current?.add(mac));
    await waitFor(() => expect(result.current?.folders).toEqual([rome, mac]));
    expect(requests.at(-1)).toEqual({
      method: "PATCH",
      body: { addWorkingFolders: [{ kind: "device", deviceId: "mac-1", path: "/Users/ray/code" }] },
    });
  });

  it("reads the list again when a turn ends, as the Concierge may have changed it", async () => {
    const { result, rerender } = renderHook(
      ({ streaming }) => useChatFolders("concierge", streaming),
      { wrapper, initialProps: { streaming: true } },
    );
    await waitFor(() => expect(result.current?.folders).toEqual([rome]));
    stored = [rome, mac];
    rerender({ streaming: false });
    await waitFor(() => expect(result.current?.folders).toEqual([rome, mac]));
    expect(requests.filter((request) => request.method === "GET")).toHaveLength(2);
  });
});
