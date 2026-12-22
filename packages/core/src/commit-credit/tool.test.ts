import { describe, expect, it } from "@rstest/core";
import type { CommitAuthor } from "./git-identity.js";
import { commitCreditTools } from "./tool.js";

type Deps = Parameters<typeof commitCreditTools>[0];

async function call(author: CommitAuthor, overrides: Partial<Deps> = {}) {
  const asked: string[] = [];
  const [tool] = commitCreditTools({
    authorOf: async () => author,
    participants: async () => [],
    choices: {
      declined: async () => false,
      markAsked: async (personId) => {
        const before = asked.includes(personId);
        asked.push(personId);
        return before;
      },
    },
    loginOf: async () => null,
    nameOf: async () => "Mei",
    origin: () => "https://lab.romeos.cc",
    widgets: "card",
    threadContext: () => ({ channel: "webchat", threadId: "c1", threadType: "private" }),
    ...overrides,
  });
  const run = async () => {
    const result = await tool.handler({}, undefined as never);
    return (result.content[0] as { text: string }).text;
  };
  return { first: await run(), second: await run() };
}

const undecided: CommitAuthor = { kind: "rome", why: "undecided", personId: "mei" };

describe("commit_credit", () => {
  it("tells the agent to name the member in the pull request and assign them", async () => {
    const { first } = await call({
      kind: "person",
      personId: "mei",
      userId: "583231",
      login: "octocat",
      name: null,
    });
    expect(first).toContain('"Requested by @octocat through Rome."');
    expect(first).toContain("--assignee octocat");
    expect(first).toContain("Do not request them as a reviewer");
  });

  it("asks an undecided member once, with a card where cards show", async () => {
    const { first, second } = await call(undecided);
    expect(first).toContain('"Requested by Mei through Rome."');
    expect(first).toContain("show_card");
    expect(first).toContain("https://lab.romeos.cc/settings/team");
    expect(second).not.toContain("show_card");
  });

  it("never falls back to a login email or an unknown chat name", async () => {
    for (const name of [null, "   ", "member@example.com", "Member <member@example.com>"]) {
      const { first } = await call(undecided, { nameOf: async () => name });
      expect(first).toContain('"Requested through Rome."');
      expect(first).not.toContain("@example.com");
      expect(first).toContain("show_card");
    }
    const { first } = await call({ kind: "rome", why: "no_person" });
    expect(first).toContain('"Requested through Rome."');
    expect(first).not.toContain("Mei");
  });

  it("offers only the opt-out when GitHub cannot call back", async () => {
    const { first } = await call(undecided, { origin: () => null });
    expect(first).toContain("Settings → Team");
    expect(first).not.toContain("connect");
  });

  it("gives the link in a chat that is the member's alone, and none in a group", async () => {
    const own = await call(undecided, { widgets: "plain_text" });
    expect(own.first).toContain("https://lab.romeos.cc/settings/team");
    const group = await call(undecided, {
      widgets: "plain_text",
      threadContext: () => ({ channel: "slack", threadId: "C1", threadType: "group" }),
    });
    expect(group.first).toContain("Settings → Team");
    expect(group.first).toContain("Post no link");
    expect(group.first).not.toContain("https://");
  });

  it("never names or asks someone who keeps their name off commits", async () => {
    const { first } = await call({ kind: "rome", why: "declined", personId: "mei" });
    expect(first).toContain('"Requested through Rome."');
    expect(first).not.toContain("Mei");
    expect(first).not.toContain("first time");
  });

  it("honors a member opting out after the turn started", async () => {
    const { first } = await call(undecided, {
      choices: { markAsked: async () => false, declined: async () => true },
    });
    expect(first).toContain('"Requested through Rome."');
    expect(first).not.toContain("Mei");
  });

  it("can credit a linked member in a group without a display name", async () => {
    const { first } = await call(
      { kind: "rome", why: "several_people" },
      {
        participants: async () => ["mei", "bob"],
        nameOf: async () => null,
        loginOf: async (id) => (id === "mei" ? "octocat" : null),
      },
    );
    expect(first).toContain('"Requested by octocat through Rome."');
  });

  it("names only participants who did not decline, including unlinked members", async () => {
    const { first } = await call(
      { kind: "rome", why: "several_people" },
      {
        participants: async () => ["mei", "bob", "tao", "bob", "member@example.com"],
        choices: { markAsked: async () => false, declined: async (id) => id === "mei" },
        nameOf: async (id) => id,
      },
    );
    expect(first).toContain('"Requested by bob, tao through Rome."');
    expect(first).not.toContain("mei");
  });

  it("names nobody when all decline or the turn has no known senders", async () => {
    for (const ids of [["mei", "bob"], []]) {
      const { first } = await call(
        { kind: "rome", why: "several_people" },
        {
          participants: async () => ids,
          choices: { markAsked: async () => false, declined: async () => true },
        },
      );
      expect(first).toContain('"Requested through Rome."');
      expect(first).not.toContain("Mei");
    }
  });

  it("says nothing about who asked for the guardian's own work", async () => {
    const { first } = await call({ kind: "guardian" });
    expect(first).toContain("this Rome's own git identity");
  });
});
