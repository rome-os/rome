// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";

const fetchJson = rs.hoisted(() => rs.fn());
rs.mock("@/lib/fetch-json", () => ({ fetchJson }));
rs.mock("@/hooks/use-apps", () => ({ useAppsList: () => ({ apps: [] }) }));

import { DesktopTraySync } from "./desktop-tray";

afterEach(() => {
  cleanup();
  fetchJson.mockReset();
});

describe("DesktopTraySync", () => {
  it("sends nothing until the chats load, then sends them", async () => {
    let answer!: (value: unknown) => void;
    fetchJson.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const setChats = rs.fn(async () => {});
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DesktopTraySync tray={{ setChats }} />
      </QueryClientProvider>,
    );
    await act(async () => {});
    expect(setChats).not.toHaveBeenCalled();

    await act(async () => {
      answer({ chats: [{ id: "main", name: "", main: true, unread: 2 }] });
    });
    expect(setChats).toHaveBeenCalledTimes(1);
    expect(setChats).toHaveBeenCalledWith([
      expect.objectContaining({ id: "main", main: true, unread: 2 }),
    ]);
  });
});
