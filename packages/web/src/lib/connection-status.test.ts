import { describe, expect, it } from "@rstest/core";
import { connectionStatus } from "@/lib/connection-status";

/**
 * The status vocabulary the guardian reads on a tile and in a detail header.
 * Core gives the status; these pin how each one is worded and which dot tone
 * it carries.
 */
describe("connectionStatus", () => {
  it("words a working account green", () => {
    expect(connectionStatus({ state: "working" })).toEqual({ label: "Connected", tone: "success" });
  });

  it("words an account that needs setting up amber, with what to set up", () => {
    expect(
      connectionStatus({
        state: "needs-setup",
        settings: [
          { id: "install", params: {}, text: "Install the app on a repository.", url: null },
        ],
      }),
    ).toEqual({
      label: "Needs setup",
      tone: "attention",
      title: "Install the app on a repository.",
    });
  });

  it("words a broken account amber, saying why", () => {
    expect(connectionStatus({ state: "broken", reason: "access-refused" })).toEqual({
      label: "Broken",
      tone: "attention",
      title: "The platform stopped accepting Rome's access. Give access again.",
    });
    expect(connectionStatus({ state: "broken", reason: "account-unknown" }).title).toBe(
      "Rome doesn't know which account this is, so it hears and sends nothing. Give access again.",
    );
  });

  it("words a kind with no account as not connected, or unavailable with the reason", () => {
    expect(connectionStatus(null, { start: "/connect" })).toEqual({
      label: "Not connected",
      tone: "muted",
    });
    expect(connectionStatus(null, null)).toEqual({ label: "Not connected", tone: "muted" });
    expect(connectionStatus(null, { unavailable: "Rome Cloud is down." })).toEqual({
      label: "Unavailable",
      tone: "muted",
      title: "Rome Cloud is down.",
    });
  });
});
