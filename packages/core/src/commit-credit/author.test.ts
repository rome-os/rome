import { describe, expect, it } from "@rstest/core";
import { commitAuthors, turnCommitAuthor } from "./author.js";
import type { CommitAuthor } from "./git-identity.js";

const MEI_ACCOUNT = "0b5e1c1e-7a4f-4c3e-9d2a-5f6e7d8c9b0a";

function authors(options: { linked?: boolean; declined?: boolean; person?: string | null } = {}) {
  return commitAuthors({
    personOfAccount: async (accountId) =>
      accountId === MEI_ACCOUNT ? (options.person === undefined ? "mei" : options.person) : null,
    accounts: {
      of: async () =>
        options.linked ? { userId: "583231", login: "octocat", name: null, avatarUrl: null } : null,
    },
    choices: { declined: async () => options.declined === true },
  });
}

const member = { kind: "visitor", accountId: MEI_ACCOUNT };

describe("who a turn's commits name", () => {
  it("keeps this Rome's own identity for the guardian and for work no person started", async () => {
    expect(await authors()({ kind: "guardian", userId: "g" }, false)).toEqual({ kind: "guardian" });
    expect(await authors()(undefined, false)).toEqual({ kind: "guardian" });
  });

  it("names a member who showed their GitHub account", async () => {
    expect(await authors({ linked: true })(member, false)).toEqual({
      kind: "person",
      personId: "mei",
      userId: "583231",
      login: "octocat",
      name: null,
    });
  });

  it("names Rome for a member who has not shown one, and says whether they said no", async () => {
    expect(await authors()(member, false)).toEqual({
      kind: "rome",
      why: "undecided",
      personId: "mei",
    });
    expect(await authors({ declined: true })(member, false)).toEqual({
      kind: "rome",
      why: "declined",
      personId: "mei",
    });
  });

  it("names Rome for several people, a community account and an unknown member", async () => {
    const linked = authors({ linked: true });
    expect(await linked(member, true)).toEqual({ kind: "rome", why: "several_people" });
    expect(await linked({ kind: "guardian" }, true)).toEqual({
      kind: "rome",
      why: "several_people",
    });
    expect(
      await linked({ kind: "community", account: { platform: "slack", id: "U1" } }, false),
    ).toEqual({ kind: "rome", why: "community" });
    expect(await authors({ person: null })(member, false)).toEqual({
      kind: "rome",
      why: "no_person",
    });
  });
});

describe("turnCommitAuthor", () => {
  const written: Array<[string, CommitAuthor]> = [];
  const identities = {
    owns: (config: string) => config.startsWith("/rome/"),
    write: (config: string, author: CommitAuthor) => {
      written.push([config, author]);
    },
  };

  it("writes the turn's author into the chat's own config and nowhere else", async () => {
    written.length = 0;
    const tell = turnCommitAuthor(identities, authors({ linked: true }));
    await tell({
      toolEnv: { GIT_CONFIG_GLOBAL: "/rome/a/config" },
      actor: member,
      severalPeople: false,
    });
    await tell({
      toolEnv: { GIT_CONFIG_GLOBAL: "/home/x/.gitconfig" },
      actor: member,
      severalPeople: false,
    });
    await tell({ toolEnv: {}, actor: member, severalPeople: false });
    expect(written).toEqual([
      [
        "/rome/a/config",
        { kind: "person", personId: "mei", userId: "583231", login: "octocat", name: null },
      ],
    ]);
  });

  it("names Rome, never the last turn's person, when it cannot tell who it is", async () => {
    written.length = 0;
    const tell = turnCommitAuthor(identities, async () => {
      throw new Error("db closed");
    });
    await tell({
      toolEnv: { GIT_CONFIG_GLOBAL: "/rome/a/config" },
      actor: member,
      severalPeople: false,
    });
    expect(written).toEqual([["/rome/a/config", { kind: "rome", why: "no_person" }]]);
  });
});
