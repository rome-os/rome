import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@rstest/core";
import { commitCredit } from "./wiring.js";

describe("an exact fork's tools' environment", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function wired() {
    root = mkdtempSync(join(tmpdir(), "rome-commit-credit-"));
    return commitCredit({
      root,
      accounts: {
        of: async (personId) =>
          personId === "bob"
            ? { userId: "2", login: "bob", name: null, avatarUrl: null }
            : { userId: "1", login: "alice", name: null, avatarUrl: null },
        linked: async () => "added",
        unlinked: async () => false,
      },
      choices: {
        declined: async () => false,
        asked: async () => false,
        decline: async () => {},
        undecline: async () => {},
        markAsked: async () => false,
      },
      cloud: { linkUrl: async () => "", read: async () => Promise.reject(new Error("unused")) },
      origin: () => null,
      personOfAccount: async (accountId) => accountId,
      nameOf: async () => null,
      hasMembers: async () => true,
      member: async () => null,
      requester: async () => undefined,
    });
  }

  it("names the person the fork acts for, never the source's", async () => {
    const credit = wired();
    const source = credit.gitConfigFor("webchat:chat-1");
    await credit.turnActs({
      toolEnv: { GIT_CONFIG_GLOBAL: source },
      actor: { kind: "visitor", accountId: "alice" },
      severalPeople: false,
    });
    const env = await credit.forkToolEnv({
      toolEnv: { ROME_CHANNEL: "webchat", GIT_CONFIG_GLOBAL: source },
      forkSessionId: "fork-1",
      actor: { kind: "visitor", accountId: "bob" },
    });
    expect(env.ROME_CHANNEL).toBe("webchat");
    expect(env.GIT_CONFIG_GLOBAL).not.toBe(source);
    const forkAuthor = readFileSync(join(env.GIT_CONFIG_GLOBAL!, "..", "author"), "utf8");
    expect(forkAuthor).toContain("2+bob@users.noreply.github.com");
    expect(readFileSync(join(source, "..", "author"), "utf8")).toContain("alice");
  });

  it("writes a chat's author file only when its author changes", async () => {
    const credit = wired();
    const config = credit.gitConfigFor("webchat:chat-2");
    const author = join(config, "..", "author");
    const turn = { toolEnv: { GIT_CONFIG_GLOBAL: config }, severalPeople: false };
    await credit.turnActs({ ...turn, actor: { kind: "visitor", accountId: "alice" } });
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(author, old, old);
    await credit.turnActs({ ...turn, actor: { kind: "visitor", accountId: "alice" } });
    expect(statSync(author).mtime.getTime()).toBe(old.getTime());
    await credit.turnActs({ ...turn, actor: { kind: "visitor", accountId: "bob" } });
    expect(readFileSync(author, "utf8")).toContain("bob");
  });

  it("fails the turn, never falls back to the guardian, when a chat's config cannot be made", async () => {
    const credit = wired();
    // A file where the chats' folder would go: nothing can be made under it.
    rmSync(join(root, "chats"), { recursive: true });
    writeFileSync(join(root, "chats"), "");
    const config = credit.gitConfigFor("webchat:chat-3");
    expect(config.startsWith(join(root, "chats"))).toBe(true);
    await expect(
      credit.turnActs({
        toolEnv: { GIT_CONFIG_GLOBAL: config },
        actor: { kind: "visitor", accountId: "alice" },
        severalPeople: false,
      }),
    ).rejects.toThrow();
  });

  it("leaves an environment with no chat config of Rome's as it is", async () => {
    const credit = wired();
    const env = await credit.forkToolEnv({
      toolEnv: { GIT_CONFIG_GLOBAL: "/home/x/.gitconfig" },
      forkSessionId: "fork-1",
    });
    expect(env).toEqual({ GIT_CONFIG_GLOBAL: "/home/x/.gitconfig" });
  });
});
