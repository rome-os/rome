import { describe, expect, it } from "@rstest/core";
import type { CommitAuthor } from "./git-identity.js";
import { commitCreditTools } from "./tool.js";

type Deps = Parameters<typeof commitCreditTools>[0];

/** The members a chat's card asked, as the wiring keeps them for one chat. */
function chat() {
  const asked = new Set<string>();
  return { has: (id: string) => asked.has(id), add: (id: string) => void asked.add(id) };
}

function tools(overrides: Partial<Deps> = {}, author?: CommitAuthor) {
  const told: string[] = [];
  const list = commitCreditTools({
    authorOf: async () => author ?? undecided,
    participants: async () => [],
    choices: {
      declined: async () => false,
      removed: async () => false,
      markAsked: async (personId) => {
        const before = told.includes(personId);
        told.push(personId);
        return before;
      },
    },
    askedHere: chat(),
    loginOf: async () => null,
    nameOf: async () => "Mei",
    origin: () => "https://lab.romeos.cc",
    widgets: "card",
    threadContext: () => ({ channel: "webchat", threadId: "c1", threadType: "private" }),
    ...overrides,
  });
  const run = async (name: string) => {
    const tool = list.find((t) => t.name === name);
    if (!tool) throw new Error(`no ${name}`);
    const result = await tool.handler({}, undefined as never);
    return (result.content[0] as { text: string }).text;
  };
  return { list, credit: () => run("commit_credit"), ask: () => run("ask_commit_credit") };
}

async function call(author: CommitAuthor, overrides: Partial<Deps> = {}) {
  const { credit } = tools(overrides, author);
  return { first: await credit(), second: await credit() };
}

const undecided: CommitAuthor = { kind: "rome", why: "undecided", personId: "mei" };

describe("commit_credit", () => {
  it("tells the agent to name the member in the pull request and assign them", async () => {
    const { first } = await call(
      { kind: "person", personId: "mei", userId: "583231", login: "octocat", name: null },
      { loginOf: async () => "octocat" },
    );
    expect(first).toContain('"Requested by @octocat through Rome."');
    expect(first).toContain("--assignee octocat");
    expect(first).toContain("Do not request them as a reviewer");
  });

  it("asks an undecided member with a card before they commit, once in each chat", async () => {
    const here = chat();
    const { credit, ask } = tools({ askedHere: here });
    const before = await credit();
    expect(before).toContain('"Requested by Mei through Rome."');
    expect(before).toContain("Before you commit, call ask_commit_credit");
    expect(before).toContain("scheduled run, do not call it");
    // Reading commit_credit asks no one: only the card counts.
    expect(await credit()).toContain("ask_commit_credit");
    const card = JSON.parse(await ask());
    expect(card.pendingInteraction).toBe(true);
    expect(card.render).toMatchObject({
      componentId: "commit-credit-card",
      builtin: true,
      props: { personId: "mei" },
    });
    expect(card.appId).toBe("core");
    // Not this time holds for the rest of the chat.
    expect(await credit()).not.toContain("ask_commit_credit");
    expect(await ask()).toContain("They were asked in this chat");
    // Their next chat asks again.
    expect(await tools().credit()).toContain("call ask_commit_credit");
    expect(await tools({ askedHere: here }).credit()).not.toContain("ask_commit_credit");
  });

  it("shows no card to a member who linked or said never since the turn started", async () => {
    const linked = tools({ loginOf: async () => "octocat" });
    expect(await linked.credit()).not.toContain("ask_commit_credit");
    expect(await linked.ask()).toContain("No card is needed");
    const never = tools({
      choices: {
        declined: async () => true,
        removed: async () => false,
        markAsked: async () => false,
      },
    });
    expect(await never.ask()).toContain("No card is needed");
  });

  it("tells the card a member took their GitHub account away", async () => {
    const { ask } = tools({
      choices: {
        declined: async () => false,
        removed: async () => true,
        markAsked: async () => false,
      },
    });
    expect(JSON.parse(await ask()).render.props).toEqual({ personId: "mei", removed: true });
  });

  it("shows no card for anyone but an undecided member, and none where cards do not show", async () => {
    const linked = tools(
      {},
      {
        kind: "person",
        personId: "mei",
        userId: "583231",
        login: "octocat",
        name: null,
      },
    );
    expect(await linked.ask()).toContain("No card is needed");
    expect(tools({ widgets: "plain_text" }).list.map((t) => t.name)).toEqual(["commit_credit"]);
  });

  it("never falls back to a login email or an unknown chat name", async () => {
    for (const name of [null, "   ", "member@example.com", "Member <member@example.com>"]) {
      const { first } = await call(undecided, { nameOf: async () => name });
      expect(first).toContain('"Requested through Rome."');
      expect(first).not.toContain("@example.com");
      expect(first).toContain("ask_commit_credit");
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

  it("names nobody once the account the turn names was removed", async () => {
    const { first } = await call(
      { kind: "person", personId: "mei", userId: "583231", login: "octocat", name: null },
      { loginOf: async () => null },
    );
    expect(first).toContain('"Requested through Rome."');
    expect(first).not.toContain("octocat");
  });

  it("honors a member opting out after the turn started", async () => {
    const { first } = await call(undecided, {
      choices: {
        removed: async () => false,
        markAsked: async () => false,
        declined: async () => true,
      },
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
        choices: {
          removed: async () => false,
          markAsked: async () => false,
          declined: async (id) => id === "mei",
        },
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
          choices: {
            removed: async () => false,
            markAsked: async () => false,
            declined: async () => true,
          },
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
