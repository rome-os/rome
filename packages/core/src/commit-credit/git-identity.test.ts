import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { ChatGitIdentities, type CommitAuthor } from "./git-identity.js";

const OCTOCAT: CommitAuthor = {
  kind: "person",
  personId: "mei",
  userId: "583231",
  login: "octocat",
  name: "The Octocat",
};

describe("each chat's git identity", () => {
  let home: string;
  let identities: ChatGitIdentities;
  let repo: string;

  // Git as the chat's shell runs it: its own global config, in a home whose
  // own config names the guardian.
  const git = (config: string, args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();

  const commit = (config: string, message: string, ...flags: string[]) => {
    writeFileSync(join(repo, "file.txt"), `${Math.random()}`);
    git(config, ["add", "file.txt"]);
    git(config, ["commit", "-q", "-m", message, ...flags]);
    return {
      author: git(config, ["log", "-1", "--format=%an <%ae>"]),
      committer: git(config, ["log", "-1", "--format=%cn <%ce>"]),
      body: git(config, ["log", "-1", "--format=%B"]),
    };
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rome-git-identity-"));
    writeFileSync(
      join(home, ".gitconfig"),
      "[user]\n\tname = Jessie\n\temail = jessie@example.test\n[init]\n\tdefaultBranch = main\n",
    );
    identities = new ChatGitIdentities(join(home, "rome", "git-identity"), {});
    identities.prepare();
    repo = join(home, "repo");
    execFileSync("git", ["init", "-q", repo], { env: { PATH: process.env.PATH, HOME: home } });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("keeps the user's own identity for the guardian", () => {
    const config = identities.configFor("webchat:chat-1");
    const made = commit(config, "Fix the parser");
    expect(made.author).toBe("Jessie <jessie@example.test>");
    expect(made.committer).toBe("Jessie <jessie@example.test>");
  });

  it("still names the member once the profile moves", () => {
    identities.configFor("webchat:chat-1");
    renameSync(join(home, "rome"), join(home, "moved"));
    const moved = new ChatGitIdentities(join(home, "moved", "git-identity"), {});
    const config = moved.configFor("webchat:chat-1");
    moved.write(config, OCTOCAT);
    expect(commit(config, "Fix the parser").author).toContain("octocat");
  });

  it("names the member as author and Rome as committer", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    const made = commit(config, "Fix the parser");
    expect(made.author).toBe("octocat <583231+octocat@users.noreply.github.com>");
    expect(made.committer).toBe("Rome OS <noreply@romeos.cc>");
  });

  it("names Rome as author and committer when no one person asked", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, { kind: "rome", why: "undecided", personId: "mei" });
    const made = commit(config, "Fix the parser");
    expect(made.author).toBe("Rome OS <noreply@romeos.cc>");
    expect(made.committer).toBe("Rome OS <noreply@romeos.cc>");
  });

  it("follows each turn: the next turn's author is read by the next commit", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    expect(commit(config, "One").author).toContain("octocat");
    identities.write(config, { kind: "guardian" });
    expect(commit(config, "Two").author).toBe("Jessie <jessie@example.test>");
  });

  it("leaves the repository's own hooks to run as before", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    expect(() => commit(config, "Refused")).toThrow();
  });

  it("keeps what the chat's shell writes with git config --global", () => {
    const config = identities.configFor("webchat:chat-1");
    git(config, ["config", "--global", "alias.st", "status"]);
    identities.write(config, OCTOCAT);
    expect(git(config, ["config", "--global", "--get", "alias.st"])).toBe("status");
    expect(git(config, ["config", "--get", "user.name"])).toBe("Jessie");
  });

  it("gives an exact fork its own author, over what its source's shell set", () => {
    const source = identities.configFor("webchat:chat-1");
    git(source, ["config", "--global", "alias.st", "status"]);
    identities.write(source, OCTOCAT);
    const fork = identities.forkConfig(source, "fork-1", { kind: "rome", why: "undecided" });
    expect(identities.owns(fork)).toBe(true);
    expect(commit(fork, "From the fork").author).toBe("Rome OS <noreply@romeos.cc>");
    expect(git(fork, ["config", "--get", "alias.st"])).toBe("status");
    // The source's own turns still name their person.
    expect(commit(source, "From the source").author).toContain("octocat");
  });

  it("gives the guardian's fork of a member's chat the guardian's identity, whatever the source names later", () => {
    const source = identities.configFor("webchat:chat-1");
    identities.write(source, OCTOCAT);
    const fork = identities.forkConfig(source, "fork-2", { kind: "guardian" });
    expect(commit(fork, "One").author).toBe("Jessie <jessie@example.test>");
    identities.write(source, { kind: "rome", why: "several_people" });
    expect(commit(fork, "Two").author).toBe("Jessie <jessie@example.test>");
  });

  it("reads the user's own config where git finds it: XDG, or an inherited GIT_CONFIG_GLOBAL", () => {
    const xdg = join(home, "xdg");
    mkdirSync(join(xdg, "git"), { recursive: true });
    writeFileSync(join(xdg, "git", "config"), "[alias]\n\tco = checkout\n");
    const viaXdg = new ChatGitIdentities(join(home, "rome", "x"), { XDG_CONFIG_HOME: xdg });
    expect(git(viaXdg.configFor("webchat:chat-1"), ["config", "--get", "alias.co"])).toBe(
      "checkout",
    );
    const own = join(home, "own.gitconfig");
    writeFileSync(own, "[user]\n\tname = Own\n\temail = own@example.test\n");
    const viaOwn = new ChatGitIdentities(join(home, "rome", "o"), { GIT_CONFIG_GLOBAL: own });
    expect(commit(viaOwn.configFor("webchat:chat-1"), "Mine").author).toBe(
      "Own <own@example.test>",
    );
  });

  it("never includes a chat's own config, as when Rome was started from a chat's shell", () => {
    const root = join(home, "rome", "s");
    const first = new ChatGitIdentities(root, {}).configFor("webchat:chat-1");
    const again = new ChatGitIdentities(root, { GIT_CONFIG_GLOBAL: first });
    const config = again.configFor("webchat:chat-2");
    expect(readFileSync(config, "utf8")).not.toContain(first);
    expect(commit(config, "Fine").author).toBe("Jessie <jessie@example.test>");
  });

  it("writes only into a chat config it made", () => {
    const elsewhere = join(home, ".gitconfig");
    expect(identities.owns(elsewhere)).toBe(false);
    identities.write(elsewhere, OCTOCAT);
    expect(readFileSync(elsewhere, "utf8")).not.toContain("octocat");
    expect(identities.owns(identities.configFor("webchat:chat-1"))).toBe(true);
  });

  it("removes the folders of chats no turn wrote for a while", () => {
    const old = identities.configFor("webchat:old");
    const fresh = identities.configFor("webchat:fresh");
    const long = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(join(dirname(old), "author"), long, long);
    identities.prune(30 * 24 * 60 * 60 * 1000);
    expect(() => readFileSync(old)).toThrow();
    expect(readFileSync(fresh, "utf8")).toContain("[include]");
  });
});
