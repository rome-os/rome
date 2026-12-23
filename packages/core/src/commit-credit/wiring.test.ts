import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@rstest/core";
import type { SessionToolContext } from "../core/session-tools.js";
import { commitCredit } from "./wiring.js";

describe("an exact fork's tools' environment", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function wired(members = true) {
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
        removed: async () => false,
        decline: async () => {},
        undecline: async () => {},
        markRemoved: async () => {},
        linked: async () => {},
        markAsked: async () => false,
      },
      cloud: { linkUrl: async () => "", read: async () => Promise.reject(new Error("unused")) },
      origin: () => null,
      personOfAccount: async (accountId) => accountId,
      participants: async () => [],
      nameOf: async () => null,
      hasMembers: async () => members,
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

  it("shares the source's config with a fork for the person it names on a Rome with no members", async () => {
    const credit = wired(false);
    const source = credit.gitConfigFor("webchat:chat-4");
    await credit.turnActs({
      toolEnv: { GIT_CONFIG_GLOBAL: source },
      actor: { kind: "visitor", accountId: "alice" },
      severalPeople: false,
    });
    const toolEnv = { ROME_CHANNEL: "webchat", GIT_CONFIG_GLOBAL: source };
    const env = await credit.forkToolEnv({
      toolEnv,
      forkSessionId: "fork-2",
      actor: { kind: "visitor", accountId: "alice" },
    });
    expect(env).toEqual(toolEnv);
    const guardian = credit.gitConfigFor("webchat:chat-5");
    const own = { GIT_CONFIG_GLOBAL: guardian };
    expect(await credit.forkToolEnv({ toolEnv: own, forkSessionId: "fork-3" })).toEqual(own);
  });

  it("gives a fork its own config on a team, even for the person its source names", async () => {
    const credit = wired();
    const source = credit.gitConfigFor("webchat:chat-6");
    await credit.turnActs({
      toolEnv: { GIT_CONFIG_GLOBAL: source },
      actor: { kind: "visitor", accountId: "alice" },
      severalPeople: false,
    });
    const env = await credit.forkToolEnv({
      toolEnv: { GIT_CONFIG_GLOBAL: source },
      forkSessionId: "fork-4",
      actor: { kind: "visitor", accountId: "alice" },
    });
    expect(env.GIT_CONFIG_GLOBAL).not.toBe(source);
    // Bob's next turn in the source leaves the fork naming Alice.
    await credit.turnActs({
      toolEnv: { GIT_CONFIG_GLOBAL: source },
      actor: { kind: "visitor", accountId: "bob" },
      severalPeople: false,
    });
    expect(readFileSync(join(env.GIT_CONFIG_GLOBAL!, "..", "author"), "utf8")).toContain("alice");
  });

  it("rewrites an author file only when it names someone else, and marks it used", async () => {
    const credit = wired();
    const config = credit.gitConfigFor("webchat:chat-2");
    const author = join(config, "..", "author");
    const turn = { toolEnv: { GIT_CONFIG_GLOBAL: config }, severalPeople: false };
    await credit.turnActs({ ...turn, actor: { kind: "visitor", accountId: "alice" } });
    const named = readFileSync(author, "utf8");
    const old = new Date("2026-01-01T00:00:00Z");
    utimesSync(author, old, old);
    await credit.turnActs({ ...turn, actor: { kind: "visitor", accountId: "alice" } });
    expect(readFileSync(author, "utf8")).toBe(named);
    expect(statSync(author).mtime.getTime()).toBeGreaterThan(old.getTime());
    // A file made again names the guardian: the next turn for Alice names her.
    rmSync(author);
    credit.gitConfigFor("webchat:chat-2");
    expect(readFileSync(author, "utf8")).not.toContain("alice");
    await credit.turnActs({ ...turn, actor: { kind: "visitor", accountId: "alice" } });
    expect(readFileSync(author, "utf8")).toBe(named);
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

describe("the chat card that asks before a member's first commit", () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function wired(stopped = false) {
    root = mkdtempSync(join(tmpdir(), "rome-commit-credit-"));
    const accounts = new Map<
      string,
      { userId: string; login: string; name: null; avatarUrl: null }
    >();
    const declined = new Set<string>();
    const credit = commitCredit({
      root,
      accounts: {
        of: async (personId) => accounts.get(personId) ?? null,
        linked: async (personId, account) => {
          accounts.set(personId, { ...account, name: null, avatarUrl: null });
          return "added";
        },
        unlinked: async (personId) => accounts.delete(personId),
      },
      choices: {
        declined: async (personId) => declined.has(personId),
        removed: async () => false,
        decline: async (personId) => {
          declined.add(personId);
        },
        undecline: async (personId) => {
          declined.delete(personId);
        },
        markRemoved: async () => {},
        linked: async () => {},
        markAsked: async () => false,
      },
      cloud: {
        linkUrl: async () => "https://cloud.example/github?state=s",
        read: async () => ({
          personId: "mei",
          userId: "583231",
          login: "octocat",
          name: null,
          avatarUrl: null,
        }),
      },
      origin: () => "https://lab.romeos.cc",
      personOfAccount: async (accountId) => accountId,
      participants: async () => [],
      nameOf: async () => null,
      hasMembers: async () => true,
      member: async () => "mei",
      requester: async () => undefined,
      cardWorkStopped: async () => stopped,
    });
    const forwarded: { url: string; body: unknown; cookie: string | null }[] = [];
    credit.answerCardsThrough(async (request) => {
      const sent = {
        url: new URL(request.url).pathname,
        body: null as unknown,
        cookie: request.headers.get("cookie"),
      };
      forwarded.push(sent);
      sent.body = await request.json();
      return new Response("{}");
    });
    return { credit, forwarded };
  }

  it("opens the page Settings → Team opens, and answers the card once the member is back", async () => {
    const { credit, forwarded } = wired();
    expect(await credit.card.presser()).toBe("mei");
    expect(await credit.card.linked("mei")).toBe(false);
    expect(await credit.card.start("mei", "msg-1")).toEqual({
      url: "https://cloud.example/github?state=s",
    });
    const back = await credit.routes.request("/team/github/return?result=r", {
      headers: { cookie: "rome_session=mei" },
    });
    expect(back.headers.get("location")).toBe("/settings/team?github=linked");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(forwarded).toEqual([
      {
        url: "/api/chat/widgets/msg-1/events",
        body: { name: "check" },
        cookie: "rome_session=mei",
      },
    ]);
    expect(await credit.card.linked("mei")).toBe(true);
    expect(await credit.card.start("mei", "msg-2")).toEqual({ linked: true });
  });

  it("answers the card a phone app pressed once the member links in Settings → Team", async () => {
    const { credit, forwarded } = wired();
    expect(credit.card.settings("mei", "msg-1")).toBe("https://lab.romeos.cc/settings/team");
    await credit.routes.request("/team/github/return?result=r");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(forwarded.map((sent) => sent.url)).toEqual(["/api/chat/widgets/msg-1/events"]);
  });

  it("records the account but answers no card whose work the member stopped", async () => {
    const { credit, forwarded } = wired(true);
    await credit.card.start("mei", "msg-1");
    await credit.routes.request("/team/github/return?result=r");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(forwarded).toEqual([]);
    expect(await credit.card.linked("mei")).toBe(true);
  });

  it("answers no card for a link started in Settings", async () => {
    const { credit, forwarded } = wired();
    await credit.routes.request("/team/github/return?result=r");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(forwarded).toEqual([]);
  });

  it("asks again in a chat whose card was answered, once the member removes the account", async () => {
    const { credit } = wired();
    const chat = {
      channelThreadKey: "chat-a",
      sessionId: "s1",
      widgets: "card",
      getTurnId: () => undefined,
      getTurnActor: () => ({ kind: "visitor", accountId: "mei" }),
      getThreadContext: () => undefined,
    } as unknown as SessionToolContext;
    const run = async (name: string) => {
      const tool = (await credit.tools(chat)).find((t) => t.name === name);
      const result = await tool?.handler({}, undefined as never);
      return (result?.content[0] as { text: string }).text;
    };
    expect(await run("commit_credit")).toContain("call ask_commit_credit");
    expect(JSON.parse(await run("ask_commit_credit")).pendingInteraction).toBe(true);
    expect(await run("commit_credit")).not.toContain("call ask_commit_credit");
    // Linked from the card, then removed in Settings → Team.
    await credit.routes.request("/team/github/return?result=r");
    await credit.routes.request("/team/github/unlink", {
      method: "POST",
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(await run("commit_credit")).toContain("call ask_commit_credit");
    // Never set and taken back in Settings → Team asks again too.
    await run("ask_commit_credit");
    const settings = (method: string) =>
      credit.routes.request("/team/github/decline", {
        method,
        headers: { "sec-fetch-site": "same-origin" },
      });
    await settings("POST");
    expect(await run("commit_credit")).not.toContain("call ask_commit_credit");
    await settings("DELETE");
    expect(await run("commit_credit")).toContain("call ask_commit_credit");
  });
});
