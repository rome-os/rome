import {
  type ActionConfig,
  ActionInvocationError,
  type AppActionRuntimeDeps,
  type AppStartedEvent,
  type AppStartedHookDeps,
} from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { EventsRepo } from "../../api/events-repo.js";
import { connectorDb } from "../../testing/db.js";
import { createAction } from "../../actions/connector-publish-owed/index.js";
import { createHook } from "./index.js";

const started: AppStartedEvent = {
  type: "app-started",
  version: 1,
  appId: "connector",
  appVersion: "0.14.0",
};

describe("connector app-started hook", () => {
  let opened: ReturnType<typeof connectorDb>;
  const published: unknown[] = [];
  let failing = false;
  /** Whether the app is on: its actions are gone while it is off. */
  let on = true;

  beforeEach(() => {
    rs.useFakeTimers();
    opened = connectorDb();
    published.length = 0;
    failing = false;
    on = true;
  });
  afterEach(() => {
    // The hook's timer goes on past a test, on a database that is closed.
    rs.clearAllTimers();
    rs.useRealTimers();
    opened.close();
  });

  const start = () => {
    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const appContext = {
      db: opened.db,
      log,
      runAction: async (name: string, args: { id: string }) => {
        if (name === "connector:connector_publish_owed") {
          if (!on) throw new ActionInvocationError(name, "not_found", "no such action");
          return createAction(
            { name } as ActionConfig,
            { appContext } as unknown as AppActionRuntimeDeps,
          ).execute({}, {} as never);
        }
        if (failing) return { status: "error", error: "bus closed" };
        published.push(args.id);
        return { status: "ok" };
      },
    };
    const deps = { appId: "connector", logger: log, appContext };
    return createHook(deps as unknown as AppStartedHookDeps).onAppStarted(started);
  };
  const owe = (eventId: string) =>
    new EventsRepo(opened.db).insertEventIfAbsent({
      eventId,
      topic: "provider:event:linear.linear_public_team_issue_created",
      provider: "linear",
      eventType: "linear_public_team_issue_created",
      receivedAt: new Date(),
      payloadJson: "{}",
    });

  it("publishes at start what a stopped Rome still owed", async () => {
    await owe("e1");
    await start();
    expect(published).toEqual(["e1"]);
  });

  it("tries a failed publish again with no other delivery", async () => {
    await owe("e1");
    failing = true;
    await start();
    failing = false;
    await rs.advanceTimersByTimeAsync(2 * 60_000);
    expect(published).toEqual(["e1"]);
  });

  it("holds an owed event while the app is off, and publishes it once the app is on", async () => {
    await owe("e1");
    failing = true;
    await start();
    failing = false;
    on = false;
    await rs.advanceTimersByTimeAsync(5 * 60_000);
    expect(published).toEqual([]);
    expect(rs.getTimerCount()).toBe(0);
    on = true;
    await start();
    expect(published).toEqual(["e1"]);
  });

  it("keeps one timer when the app starts again", async () => {
    await start();
    const timers = rs.getTimerCount();
    await start();
    expect(rs.getTimerCount()).toBe(timers);
  });
});
