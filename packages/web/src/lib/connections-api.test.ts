import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  composioStatusOf,
  fetchComposioStatus,
  fetchConnectionsView,
  CONNECTIONS_REFRESH_INTERVAL_MS,
  INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS,
  INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS,
  connectionsRefreshInterval,
  type Kind,
} from "@/lib/connections-api";

/** Rome's GitHub App as `kinds` lists it: an account core is still
 *  checking, one it has an answer for, or none. */
function githubApp(account: "checking" | "answered" | "none"): Kind[] {
  return [
    {
      kind: "github_app",
      name: "GitHub",
      icon: { url: null },
      origin: "rome",
      status: account === "none" ? null : { state: "working" },
      connect: null,
      accounts:
        account === "none"
          ? []
          : [
              {
                id: "conn-github-app",
                name: null,
                handle: null,
                status: { state: "working" },
                ...(account === "checking" ? { checking: true as const } : {}),
              },
            ],
    },
  ];
}

describe("connectionsRefreshInterval", () => {
  function clocked() {
    let clock = 0;
    return {
      interval: connectionsRefreshInterval(() => clock),
      tick: (ms: number) => void (clock += ms),
    };
  }

  it("reads again in half a second while core is still checking an account", () => {
    const { interval } = clocked();
    expect(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS).toBe(500);
    expect(interval(githubApp("checking"))).toBe(500);
  });

  it("keeps the half-second reads to 30 seconds, then reads every 30 seconds", () => {
    const { interval, tick } = clocked();
    const unknown = githubApp("checking");
    const waits: number[] = [];
    for (let elapsed = 0; elapsed < 2 * 60_000; ) {
      const wait = interval(unknown);
      waits.push(wait);
      tick(wait);
      elapsed += wait;
    }
    const quick = waits.filter((wait) => wait === INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    expect(quick).toHaveLength(
      INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS / INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS,
    );
    expect(
      waits.slice(quick.length).every((wait) => wait === CONNECTIONS_REFRESH_INTERVAL_MS),
    ).toBe(true);
  });

  it("goes back to 30 seconds once the check ends", () => {
    const { interval } = clocked();
    interval(githubApp("checking"));
    expect(interval(githubApp("answered"))).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
  });

  it("stops the sooner reads 30 seconds into a check, until it ends", () => {
    const { interval, tick } = clocked();
    const unknown = githubApp("checking");
    expect(interval(unknown)).toBe(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    tick(INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS - INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    expect(interval(unknown)).toBe(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    tick(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    expect(interval(unknown)).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    tick(10 * 60_000);
    expect(interval(unknown)).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);

    expect(interval(githubApp("answered"))).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    expect(interval(unknown)).toBe(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
  });

  it("keeps 30 seconds with no account being checked, or before the first read", () => {
    const { interval } = clocked();
    expect(interval(githubApp("none"))).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    expect(interval(undefined)).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
  });
});

describe("reading in the dashboard's language", () => {
  afterEach(() => rs.unstubAllGlobals());

  /** The `Accept-Language` each read sends, whatever the browser's own is. */
  function capture() {
    const sent: (string | null)[] = [];
    rs.stubGlobal(
      "fetch",
      rs.fn(async (_url: string, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("accept-language"));
        return Response.json({ kinds: [], connections: [], composio: null });
      }),
    );
    return sent;
  }

  it("asks core for the language the dashboard shows", async () => {
    const sent = capture();
    await fetchConnectionsView("zh-TW");
    await fetchComposioStatus("zh-CN");
    expect(sent).toEqual(["zh-TW", "zh-CN"]);
  });

  it("puts what the Composio account does on its status", () => {
    const composio = {
      installed: true,
      loggedIn: true,
      loginPending: false,
      webUrl: null,
      orgId: null,
      testUserId: null,
      error: null,
    };
    expect(composioStatusOf({ composio, about: { lines: ["Act"] } })?.about).toEqual({
      lines: ["Act"],
    });
    expect(composioStatusOf({ composio: null, about: { lines: ["Act"] } })).toBeNull();
  });
});
