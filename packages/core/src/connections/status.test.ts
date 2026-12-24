import { describe, expect, it } from "@rstest/core";
import { connectionStatus } from "./status.js";

const setting = {
  id: "line.webhook",
  params: {},
  text: "Turn on Use webhook",
  url: "https://manager.line.biz/",
};

describe("connectionStatus", () => {
  it("is working when the grant is accepted and nothing is missing", () => {
    expect(
      connectionStatus({
        grant: "working",
        accountUnknown: false,
        settings: [],
        permissionMissing: false,
      }),
    ).toEqual({
      state: "working",
    });
  });

  it("needs setup with each missing setting, and no reconnect", () => {
    expect(
      connectionStatus({
        grant: "working",
        accountUnknown: false,
        settings: [setting],
        permissionMissing: false,
      }),
    ).toEqual({ state: "needs-setup", settings: [setting] });
  });

  it("is broken when only a reconnect helps, whatever the settings say", () => {
    expect(
      connectionStatus({
        grant: "broken",
        accountUnknown: false,
        settings: [setting],
        permissionMissing: false,
      }),
    ).toEqual({ state: "broken", reason: "access-refused" });
    expect(
      connectionStatus({
        grant: "working",
        accountUnknown: true,
        settings: [setting],
        permissionMissing: false,
      }),
    ).toEqual({ state: "broken", reason: "account-unknown" });
    expect(
      connectionStatus({
        grant: "working",
        accountUnknown: false,
        settings: [setting],
        permissionMissing: true,
      }),
    ).toEqual({ state: "broken", reason: "permission-missing" });
  });

  it("has no status while the connection has no access", () => {
    expect(
      connectionStatus({
        grant: null,
        accountUnknown: false,
        settings: [],
        permissionMissing: false,
      }),
    ).toBeNull();
  });
});
