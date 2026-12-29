// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { DashboardIdentity } from "@rome/api-types";
import { loadNewChatDraft, saveNewChatDraft } from "@/lib/new-chat-draft-storage";
import { SIDEBAR_APPS_KEY } from "@/lib/sidebar-apps-storage";
import {
  cancelAccountSwitch,
  markAccountSwitch,
  settleAccountSwitch,
  takeFailedSwitch,
} from "./account-switch";

const EVAN: DashboardIdentity = {
  kind: "guardian",
  userId: "evan",
  displayName: "Evan",
  avatarUrl: null,
};
const MEI: DashboardIdentity = {
  kind: "visitor",
  accountId: "mei",
  email: "mei@example.com",
  displayName: null,
  avatarUrl: null,
};

function saveDraft() {
  saveNewChatDraft({
    version: 1,
    text: "Evan's draft",
    projectPath: "default",
    agentMention: null,
    skill: null,
  });
}

afterEach(() => {
  rs.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  takeFailedSwitch();
});

function signedInAs(identity: DashboardIdentity) {
  return rs.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response(JSON.stringify(identity), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
}

describe("settleAccountSwitch", () => {
  it("asks nothing and keeps the draft when no switch is under way", async () => {
    const fetchSpy = signedInAs(MEI);
    saveDraft();

    await settleAccountSwitch();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(loadNewChatDraft()).not.toBeNull();
  });

  it("drops the earlier account's draft before it resolves when another account came back", async () => {
    signedInAs(MEI);
    saveDraft();
    markAccountSwitch(EVAN);

    await settleAccountSwitch();

    expect(loadNewChatDraft()).toBeNull();
    expect(takeFailedSwitch()).toBeNull();
  });

  it("drops the earlier account's sidebar apps only when another account came back", async () => {
    localStorage.setItem(SIDEBAR_APPS_KEY, JSON.stringify([{ id: "books" }]));
    signedInAs(EVAN);
    markAccountSwitch(EVAN);
    await settleAccountSwitch();
    expect(localStorage.getItem(SIDEBAR_APPS_KEY)).not.toBeNull();

    signedInAs(MEI);
    markAccountSwitch(EVAN);
    await settleAccountSwitch();
    expect(localStorage.getItem(SIDEBAR_APPS_KEY)).toBeNull();
  });

  it("keeps the draft when the same account came back", async () => {
    signedInAs(EVAN);
    saveDraft();
    markAccountSwitch(EVAN);

    await settleAccountSwitch();

    expect(loadNewChatDraft()).not.toBeNull();
  });

  it("keeps the draft when the guardian comes back under another session subject", async () => {
    // A password session names the local username, a Rome Cloud one the account id.
    signedInAs({ ...EVAN, userId: "cloud-account-id" });
    saveDraft();
    markAccountSwitch(EVAN);

    await settleAccountSwitch();

    expect(loadNewChatDraft()).not.toBeNull();
  });

  it("goes on without a marker when storage is blocked", async () => {
    const fetchSpy = signedInAs(MEI);
    rs.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    rs.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });

    expect(() => markAccountSwitch(EVAN)).not.toThrow();
    await settleAccountSwitch();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps the draft on an offline reload after a switch that never started", async () => {
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    saveDraft();
    markAccountSwitch(EVAN);
    cancelAccountSwitch();

    await settleAccountSwitch();

    expect(loadNewChatDraft()).not.toBeNull();
  });

  it("drops the draft when it cannot tell who is signed in", async () => {
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    saveDraft();
    markAccountSwitch(EVAN);

    await settleAccountSwitch();

    expect(loadNewChatDraft()).toBeNull();
  });

  it.each([
    ["/login?visitor=error&reason=forbidden", "refused"],
    ["/login?cloud=error&reason=not_owner", "refused"],
    ["/login?cloud=error&reason=network", "failed"],
  ])("reports a switch that came back to %s as %s, once", async (url, outcome) => {
    signedInAs(EVAN);
    markAccountSwitch(EVAN);
    window.history.replaceState(null, "", url);

    await settleAccountSwitch();

    expect(takeFailedSwitch()).toBe(outcome);
    expect(takeFailedSwitch()).toBeNull();
  });
});
