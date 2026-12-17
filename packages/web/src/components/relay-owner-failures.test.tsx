// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import type { KindEntry } from "@rome/api-types/connection-kinds";
import i18n from "@/i18n";
import {
  type RelayOwnerFailures,
  RelayOwnerFailuresList,
  relayOwnerName,
} from "./relay-owner-failures";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  rs.useRealTimers();
  await i18n.changeLanguage("en");
});

function kind(kind: string, name: string, otherWays?: KindEntry[]): KindEntry {
  return {
    kind,
    name,
    icon: { url: null },
    origin: "rome",
    status: null,
    connect: null,
    accounts: [],
    ...(otherWays ? { otherWays } : {}),
  };
}

const kinds = [kind("line", "LINE"), kind("slack", "Slack (legacy)", [kind("slack_app", "Slack")])];
const apps = [{ id: "connector", displayName: "Connector" }];

describe("relayOwnerName", () => {
  it("names a kind of connection by the kind's name, also when offered under another kind", () => {
    expect(relayOwnerName("line", kinds, apps)).toBe("LINE");
    expect(relayOwnerName("slack_app", kinds, apps)).toBe("Slack");
  });

  it("names an app by its name", () => {
    expect(relayOwnerName("apps/connector", kinds, apps)).toBe("Connector");
  });

  it("falls back to the name in the URL when nothing matches", () => {
    expect(relayOwnerName("apps/gone", kinds, apps)).toBe("gone");
    expect(relayOwnerName("telegram", kinds, apps)).toBe("telegram");
  });

  it("is null when the URL gave no name", () => {
    expect(relayOwnerName(null, kinds, apps)).toBeNull();
    expect(relayOwnerName(null, null, null)).toBeNull();
  });

  it("is undefined, not the raw name, until the list the name comes from loads", () => {
    expect(relayOwnerName("apps/connector", kinds, null)).toBeUndefined();
    expect(relayOwnerName("slack_app", null, apps)).toBeUndefined();
    expect(relayOwnerName("apps/connector", null, apps)).toBe("Connector");
    expect(relayOwnerName("slack_app", kinds, null)).toBe("Slack");
  });
});

function renderList(
  failures: RelayOwnerFailures[],
  { holdApps = false }: { holdApps?: boolean } = {},
) {
  const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
  ) => {
    const url = String(input);
    if (holdApps && url === "/api/apps") return new Promise<Response>(() => {});
    const body =
      url === "/api/connections" ? { kinds, connections: [] } : url === "/api/apps" ? { apps } : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as typeof fetch);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = (list: RelayOwnerFailures[]) => (
    <QueryClientProvider client={queryClient}>
      <RelayOwnerFailuresList failures={list} />
    </QueryClientProvider>
  );
  const view = render(ui(failures));
  const update = (list: RelayOwnerFailures[]) => view.rerender(ui(list));
  return { fetchSpy, view, update };
}

describe("RelayOwnerFailuresList", () => {
  it("shows per owner what was rejected and what failed", async () => {
    const at = Date.now() - 5 * 60_000;
    renderList([
      {
        owner: "slack_app",
        rejected: 2,
        failed: 0,
        last: { seq: 1, status: 401, error: null, at },
      },
      { owner: null, rejected: 0, failed: 1, last: { seq: 2, status: null, error: "x", at } },
    ]);

    expect(await screen.findByText("Slack")).toBeTruthy();
    expect(screen.getByText("2 rejected · latest 5 minutes ago")).toBeTruthy();
    expect(screen.getByText("Deposit URL and other URLs")).toBeTruthy();
    expect(screen.getByText("1 failed attempt · latest 5 minutes ago")).toBeTruthy();
  });

  it("writes the latest failure's age in the selected language", async () => {
    await i18n.changeLanguage("zh-CN");
    const at = Date.now() - 5 * 60_000;
    renderList([
      { owner: "line", rejected: 1, failed: 0, last: { seq: 1, status: 401, error: null, at } },
    ]);

    expect(await screen.findByText("LINE")).toBeTruthy();
    expect(screen.getByText("1 个被拒绝 · 最近一次：5分钟前")).toBeTruthy();
  });

  it("moves the latest failure's age on while the failures stay the same", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    const at = Date.now() - 2 * 60_000;
    renderList([
      { owner: "line", rejected: 1, failed: 0, last: { seq: 1, status: 401, error: null, at } },
    ]);
    expect(await screen.findByText("1 rejected · latest 2 minutes ago")).toBeTruthy();

    await act(async () => {
      await rs.advanceTimersByTimeAsync(3 * 60_000);
    });

    expect(screen.getByText("1 rejected · latest 5 minutes ago")).toBeTruthy();
  });

  it("measures a failure that a poll brings in between ticks from now", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    const line = (at: number): RelayOwnerFailures => ({
      owner: "line",
      rejected: 1,
      failed: 0,
      last: { seq: 1, status: 401, error: null, at },
    });
    const { update } = renderList([line(Date.now() - 2 * 60_000)]);
    expect(await screen.findByText("1 rejected · latest 2 minutes ago")).toBeTruthy();

    await act(async () => {
      await rs.advanceTimersByTimeAsync(50_000);
    });
    update([line(Date.now() - 1_000)]);
    expect(screen.getByText("1 rejected · latest just now")).toBeTruthy();

    await act(async () => {
      await rs.advanceTimersByTimeAsync(70_000);
    });
    expect(screen.getByText("1 rejected · latest 1 minute ago")).toBeTruthy();
  });

  it("says a failure under a minute old happened just now, in the selected language", async () => {
    await i18n.changeLanguage("zh-TW");
    const at = Date.now() - 30_000;
    renderList([
      { owner: "line", rejected: 1, failed: 0, last: { seq: 1, status: 401, error: null, at } },
    ]);

    expect(await screen.findByText("1 個被拒絕 · 最近一次：剛剛")).toBeTruthy();
  });

  it("counts elapsed days rather than naming a calendar day", async () => {
    const at = Date.now() - 30 * 3_600_000;
    renderList([
      { owner: "line", rejected: 1, failed: 0, last: { seq: 1, status: 401, error: null, at } },
    ]);

    expect(await screen.findByText("1 rejected · latest 1 day ago")).toBeTruthy();
  });

  it("holds back an app's raw id until the apps list loads", async () => {
    const at = Date.now() - 5 * 60_000;
    renderList(
      [
        {
          owner: "apps/connector",
          rejected: 1,
          failed: 0,
          last: { seq: 1, status: 401, error: null, at },
        },
      ],
      { holdApps: true },
    );

    expect(await screen.findByText("1 rejected · latest 5 minutes ago")).toBeTruthy();
    expect(screen.queryByText("connector")).toBeNull();
  });

  it("renders nothing and asks for nothing with no failures", () => {
    const { fetchSpy, view } = renderList([]);

    expect(view.container.innerHTML).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
