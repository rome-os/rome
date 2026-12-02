import { describe, expect, it } from "@rstest/core";
import {
  DASHBOARD_ACTIVE_MS,
  DASHBOARD_AWAY_GRACE_MS,
  DashboardActivity,
} from "./dashboard-activity.js";

function activityAt() {
  let now = 1_000_000;
  const activity = new DashboardActivity(() => now);
  return {
    activity,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("DashboardActivity", () => {
  it("counts a dashboard as active only from its first active signal", () => {
    const { activity } = activityAt();
    const socket = activity.open("guardian");
    expect(activity.isActive("guardian")).toBe(false);
    socket.active();
    expect(activity.isActive("guardian")).toBe(true);
  });

  it("counts a dashboard for one minute after its last active signal", () => {
    expect(DASHBOARD_ACTIVE_MS).toBe(60_000);
    const { activity, advance } = activityAt();
    const socket = activity.open("guardian");
    socket.active();
    advance(DASHBOARD_ACTIVE_MS - 1);
    expect(activity.isActive("guardian")).toBe(true);
    socket.active();
    advance(DASHBOARD_ACTIVE_MS - 1);
    expect(activity.isActive("guardian")).toBe(true);
    advance(1);
    expect(activity.isActive("guardian")).toBe(false);
  });

  it("keeps counting a dashboard for 30 seconds after it says away, until it is active again", () => {
    expect(DASHBOARD_AWAY_GRACE_MS).toBe(30_000);
    const { activity, advance } = activityAt();
    const socket = activity.open("guardian");
    socket.active();
    socket.away();
    advance(DASHBOARD_AWAY_GRACE_MS - 1);
    expect(activity.isActive("guardian")).toBe(true);
    // A repeated away never restarts the grace.
    socket.away();
    advance(1);
    expect(activity.isActive("guardian")).toBe(false);
    socket.active();
    expect(activity.isActive("guardian")).toBe(true);
    // Back within the grace: the away is forgotten.
    socket.away();
    advance(DASHBOARD_AWAY_GRACE_MS / 2);
    socket.active();
    advance(DASHBOARD_AWAY_GRACE_MS);
    expect(activity.isActive("guardian")).toBe(true);
  });

  it("never stretches the minute after the last active signal with the grace", () => {
    const { activity, advance } = activityAt();
    const socket = activity.open("guardian");
    socket.active();
    advance(DASHBOARD_ACTIVE_MS - 10_000);
    socket.away();
    advance(10_000);
    expect(activity.isActive("guardian")).toBe(false);
  });

  it("shows each of a person's open dashboards with its last signals", () => {
    const { activity, advance } = activityAt();
    const app = activity.open("guardian", "desktop app");
    const tab = activity.open("guardian");
    activity.open("visitor:acct-1").active();
    app.active();
    advance(12_000);
    app.away();
    advance(3_400);
    expect(activity.seen().get("guardian")).toEqual([
      { client: "desktop app", activeAgoS: 15.4, awayAgoS: 3.4, counts: true, countsForS: 26.6 },
      { client: "browser", activeAgoS: null, awayAgoS: null, counts: false, countsForS: 0 },
    ]);
    tab.close();
    expect(activity.seen().get("guardian")).toHaveLength(1);
  });

  it("stops counting a closed socket at once, and for good", () => {
    const { activity } = activityAt();
    const socket = activity.open("guardian");
    socket.active();
    socket.close();
    expect(activity.isActive("guardian")).toBe(false);
    socket.active();
    expect(activity.isActive("guardian")).toBe(false);
  });

  it("is active while any one dashboard is", () => {
    const { activity, advance } = activityAt();
    const laptop = activity.open("guardian");
    const desktop = activity.open("guardian");
    laptop.active();
    advance(DASHBOARD_ACTIVE_MS / 2);
    desktop.active();
    laptop.away();
    advance(DASHBOARD_AWAY_GRACE_MS);
    expect(activity.isActive("guardian")).toBe(true);
    desktop.close();
    expect(activity.isActive("guardian")).toBe(false);
  });

  it("counts a dashboard only for the person signed in on it", () => {
    const { activity } = activityAt();
    activity.open("visitor:acct-1").active();
    expect(activity.isActive("visitor:acct-1")).toBe(true);
    expect(activity.isActive("guardian")).toBe(false);
    expect(activity.isActive("visitor:acct-2")).toBe(false);
  });
});
