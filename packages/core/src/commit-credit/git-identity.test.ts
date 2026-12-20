import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { ChatGitIdentities, type CommitAuthor, ROME_CO_AUTHOR_TRAILER } from "./git-identity.js";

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
    identities = new ChatGitIdentities(join(home, "rome", "git-identity"));
    identities.prepare();
    repo = join(home, "repo");
    execFileSync("git", ["init", "-q", repo], { env: { PATH: process.env.PATH, HOME: home } });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("keeps the user's own identity for the guardian, with Rome as co-author", () => {
    const config = identities.configFor("webchat:chat-1");
    const made = commit(config, "Fix the parser");
    expect(made.author).toBe("Jessie <jessie@example.test>");
    expect(made.committer).toBe("Jessie <jessie@example.test>");
    expect(made.body).toBe(`Fix the parser\n\n${ROME_CO_AUTHOR_TRAILER}`);
  });

  it("names the member as author and Rome as committer and co-author", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    const made = commit(config, "Fix the parser");
    expect(made.author).toBe("octocat <583231+octocat@users.noreply.github.com>");
    expect(made.committer).toBe("Rome OS <noreply@romeos.cc>");
    expect(made.body).toBe(`Fix the parser\n\n${ROME_CO_AUTHOR_TRAILER}`);
  });

  it("adds the co-author line once, even when the model wrote it already", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    const made = commit(config, `Fix the parser\n\nCo-authored-by: Rome OS <noreply@romeos.cc>`);
    expect(made.body.match(/rome os/gi)?.length).toBe(1);
  });

  it("names Rome alone when Rome is the author, dropping a co-author line the model wrote", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, { kind: "rome", why: "undecided", personId: "mei" });
    const made = commit(config, `Fix the parser\n\n${ROME_CO_AUTHOR_TRAILER}`);
    expect(made.author).toBe("Rome OS <noreply@romeos.cc>");
    expect(made.committer).toBe("Rome OS <noreply@romeos.cc>");
    expect(made.body).toBe("Fix the parser");
  });

  it("follows each turn: the next turn's author is read by the next commit", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    expect(commit(config, "One").author).toContain("octocat");
    identities.write(config, { kind: "guardian" });
    expect(commit(config, "Two").author).toBe("Jessie <jessie@example.test>");
  });

  it("names Rome as co-author under --no-verify too", () => {
    const config = identities.configFor("webchat:chat-1");
    identities.write(config, OCTOCAT);
    expect(commit(config, "Skip checks", "--no-verify").body).toContain(ROME_CO_AUTHOR_TRAILER);
  });

  it("still runs the repository's own hooks, and stops when one refuses", () => {
    const config = identities.configFor("webchat:chat-1");
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, '#!/bin/sh\necho ran > "$(git rev-parse --git-dir)/ran"\n');
    chmodSync(hook, 0o755);
    commit(config, "One");
    expect(readFileSync(join(repo, ".git", "ran"), "utf8").trim()).toBe("ran");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    expect(() => commit(config, "Two")).toThrow();
  });

  it("runs the hooks of the user's own global hooks folder in place of the repository's", () => {
    const own = join(home, "my-hooks");
    mkdirSync(own);
    writeFileSync(join(own, "pre-commit"), '#!/bin/sh\necho ran > "$HOME/global-ran"\n');
    chmodSync(join(own, "pre-commit"), 0o755);
    writeFileSync(
      join(home, ".gitconfig"),
      "[user]\n\tname = Jessie\n\temail = jessie@example.test\n[core]\n\thooksPath = ~/my-hooks\n",
    );
    const config = identities.configFor("webchat:chat-1");
    commit(config, "One");
    expect(readFileSync(join(home, "global-ran"), "utf8").trim()).toBe("ran");
  });

  it("still runs a local repository's server hooks on a push to it", () => {
    const bare = join(home, "bare.git");
    execFileSync("git", ["init", "-q", "--bare", bare], {
      env: { PATH: process.env.PATH, HOME: home },
    });
    writeFileSync(join(bare, "hooks", "pre-receive"), "#!/bin/sh\necho refused >&2\nexit 1\n");
    chmodSync(join(bare, "hooks", "pre-receive"), 0o755);
    const config = identities.configFor("webchat:chat-1");
    commit(config, "One");
    expect(() => git(config, ["push", "-q", bare, "HEAD:main"])).toThrow();
  });

  it("keeps what the chat's shell writes with git config --global", () => {
    const config = identities.configFor("webchat:chat-1");
    git(config, ["config", "--global", "alias.st", "status"]);
    identities.write(config, OCTOCAT);
    expect(git(config, ["config", "--global", "--get", "alias.st"])).toBe("status");
    expect(git(config, ["config", "--get", "user.name"])).toBe("Jessie");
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
