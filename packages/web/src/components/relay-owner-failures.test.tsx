// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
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

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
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
  });
});

function renderList(failures: RelayOwnerFailures[]) {
  const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
  ) => {
    const url = String(input);
    const body =
      url === "/api/connections" ? { kinds, connections: [] } : url === "/api/apps" ? { apps } : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as typeof fetch);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <RelayOwnerFailuresList failures={failures} />
    </QueryClientProvider>,
  );
  return { fetchSpy, view };
}

describe("RelayOwnerFailuresList", () => {
  it("shows per owner what was refused and what failed", async () => {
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
    expect(screen.getByText("2 refused · latest 5 minutes ago")).toBeTruthy();
    expect(screen.getByText("Deposit URL and other addresses")).toBeTruthy();
    expect(screen.getByText("1 failed try · latest 5 minutes ago")).toBeTruthy();
  });

  it("renders nothing and asks for nothing with no failures", () => {
    const { fetchSpy, view } = renderList([]);

    expect(view.container.innerHTML).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
