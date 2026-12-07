import { describe, expect, it } from "@rstest/core";
import {
  CONNECTIONS_REFRESH_INTERVAL_MS,
  INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS,
  INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS,
  connectionsRefreshInterval,
  type ApiConnection,
  type ConnectionState,
} from "@/lib/connections-api";

function githubApp(state: ConnectionState | null, installations: number | null): ApiConnection {
  return {
    id: state ? "conn-github-app" : null,
    connectionKind: "github_app",
    label: "GitHub",
    state,
    grants: { user: state ? "authorized" : "unauthorized" },
    display: { user: null },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    install: { url: "https://github.com/apps/rome-os/installations/new", installations },
  };
}

describe("connectionsRefreshInterval", () => {
  function clocked() {
    let clock = 0;
    return {
      interval: connectionsRefreshInterval(() => clock),
      tick: (ms: number) => void (clock += ms),
    };
  }

  it("reads again in half a second while a working GitHub App's installations are unknown", () => {
    const { interval } = clocked();
    expect(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS).toBe(500);
    expect(interval([githubApp("working", null)])).toBe(500);
  });

  it("keeps the half-second reads to 30 seconds, then reads every 30 seconds", () => {
    const { interval, tick } = clocked();
    const unknown = [githubApp("working", null)];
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

  it("goes back to 30 seconds once GitHub answers, with none or some", () => {
    const { interval } = clocked();
    interval([githubApp("working", null)]);
    expect(interval([githubApp("working", 0)])).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    expect(interval([githubApp("working", 2)])).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
  });

  it("stops the sooner reads 30 seconds into an unknown count, until GitHub answers", () => {
    const { interval, tick } = clocked();
    const unknown = [githubApp("working", null)];
    expect(interval(unknown)).toBe(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    tick(INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS - INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    expect(interval(unknown)).toBe(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    tick(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
    expect(interval(unknown)).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    tick(10 * 60_000);
    expect(interval(unknown)).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);

    expect(interval([githubApp("working", 1)])).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    expect(interval(unknown)).toBe(INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS);
  });

  it("keeps 30 seconds when the GitHub App is not working, or before the first read", () => {
    const { interval } = clocked();
    expect(interval([githubApp(null, null)])).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    expect(interval([githubApp("broken", null)])).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
    expect(interval(undefined)).toBe(CONNECTIONS_REFRESH_INTERVAL_MS);
  });
});
