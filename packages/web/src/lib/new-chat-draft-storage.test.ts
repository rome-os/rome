// @rstest-environment jsdom
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { loadChatDraft, NEW_CHAT_DRAFT } from "./chat-draft-storage";
import {
  clearNewChatDraft,
  currentAuthEpoch,
  invalidateNewChatDrafts,
  loadNewChatDraft,
  saveNewChatDraft,
  type NewChatDraft,
} from "./new-chat-draft-storage";

const empty: NewChatDraft = {
  version: 1,
  text: "",
  projectPath: "default",
  agentMention: null,
  skill: null,
};
afterEach(() => {
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

describe("new-chat draft storage", () => {
  it("round-trips raw text and context as the new chat's draft", () => {
    const draft: NewChatDraft = {
      ...empty,
      text: "  中文🙂\n  ",
      projectPath: "project",
      agentMention: { appId: "app", agentName: "agent", appLabel: "App" },
      skill: { name: "skill", iconUrl: null },
    };
    saveNewChatDraft(draft);
    expect(loadNewChatDraft()).toEqual(draft);
    expect(loadChatDraft(NEW_CHAT_DRAFT)).toMatchObject({
      text: draft.text,
      skill: draft.skill,
      context: { projectPath: "project", agentMention: draft.agentMention },
    });
  });

  it("keeps the files picked for the new chat", () => {
    const uploads = [{ id: "u1", file: new File(["x"], "plan.txt") }];
    saveNewChatDraft({ ...empty, text: "with a file", uploads });
    expect(loadNewChatDraft()?.uploads).toEqual(uploads);
  });

  it("removes an empty/default draft", () => {
    saveNewChatDraft({ ...empty, text: "draft" });
    saveNewChatDraft(empty);
    expect(loadNewChatDraft()).toBeNull();
  });

  it("keeps context-only drafts", () => {
    saveNewChatDraft({ ...empty, skill: { name: "skill" } });
    expect(loadNewChatDraft()?.skill).toEqual({ name: "skill" });
  });

  it("removes a draft when another tab changes the epoch", () => {
    saveNewChatDraft({ ...empty, text: "private draft" });
    localStorage.setItem("rome:auth-epoch", "next-login");
    expect(loadNewChatDraft()).toBeNull();
    saveNewChatDraft({ ...empty, text: "new user's draft" });
    expect(loadNewChatDraft()?.text).toBe("new user's draft");
  });

  it("refuses writes from a captured epoch after another tab logs out", () => {
    const epoch = currentAuthEpoch();
    saveNewChatDraft({ ...empty, text: "private draft" }, epoch);
    localStorage.setItem("rome:auth-epoch", "other-tab-logout");
    saveNewChatDraft({ ...empty, text: "stale edit" }, epoch);
    expect(loadNewChatDraft()).toBeNull();
  });

  it("is gone in every tab after a logout", () => {
    saveNewChatDraft({ ...empty, text: "tab A private draft" });
    invalidateNewChatDrafts();
    expect(localStorage.getItem("rome:auth-epoch")).toBeTruthy();
    expect(loadNewChatDraft()).toBeNull();
  });

  it("does not restore or persist content when the shared epoch cannot be read", () => {
    saveNewChatDraft({ ...empty, text: "private draft" });
    rs.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(loadNewChatDraft()).toBeNull();
    expect(() => saveNewChatDraft({ ...empty, text: "local edit" })).not.toThrow();
    expect(loadNewChatDraft()).toBeNull();
  });

  it("tolerates disabled or full storage", () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const)
      rs.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error("blocked");
      });
    expect(loadNewChatDraft()).toBeNull();
    expect(() => saveNewChatDraft({ ...empty, text: "local" })).not.toThrow();
    expect(() => saveNewChatDraft(empty)).not.toThrow();
    expect(() => clearNewChatDraft()).not.toThrow();
    expect(() => invalidateNewChatDrafts()).not.toThrow();
  });
});
