// The git identity of each chat's agent: who the commits it makes name as
// their author. Every chat's shell reads its own global git config
// (GIT_CONFIG_GLOBAL), which includes the user's own and, last, an author file
// that Rome rewrites at the start of each turn for whoever the turn acts for.
// Git reads its config again for every command, so a chat whose turns come
// from different people names each one in turn. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Rome as a git identity: the author of commits no one person asked for,
 *  and the committer of a member's. */
export const ROME_GIT_NAME = "Rome OS";
export const ROME_GIT_EMAIL = "noreply@romeos.cc";

/** Who a turn's commits name as their author. */
export type CommitAuthor =
  /** This Rome's own git identity, as the user set it or the GitHub
   *  connection filled it in: the guardian, and work no person started. */
  | { kind: "guardian" }
  /** A member who showed their GitHub account and agreed. */
  | { kind: "person"; personId: string; userId: string; login: string; name: string | null }
  /** Rome, with why no one person is named. */
  | {
      kind: "rome";
      why: "several_people" | "community" | "no_person" | "undecided" | "declined";
      personId?: string;
    };

/** The address GitHub credits to an account, which never exposes a real email. */
export function githubNoreplyEmail(userId: string, login: string): string {
  return `${userId}+${login}@users.noreply.github.com`;
}

/** A value as git's config syntax reads it: quoted, with `"` and `\` escaped. */
function quoted(value: string): string {
  return `"${value.replace(/[\r\n]/g, " ").replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

function identityLines(section: "author" | "committer", name: string, email: string): string[] {
  return [`[${section}]`, `\tname = ${quoted(name)}`, `\temail = ${quoted(email)}`];
}

/** The author file's text for `author`. */
export function authorFileText(author: CommitAuthor): string {
  const lines = [
    "# Rome rewrites this file at the start of each turn: who the commits of",
    "# that turn name. Your own settings go in the chat's global config.",
  ];
  if (author.kind === "person") {
    lines.push(
      ...identityLines("author", author.login, githubNoreplyEmail(author.userId, author.login)),
      ...identityLines("committer", ROME_GIT_NAME, ROME_GIT_EMAIL),
    );
  } else if (author.kind === "rome") {
    lines.push(
      ...identityLines("author", ROME_GIT_NAME, ROME_GIT_EMAIL),
      ...identityLines("committer", ROME_GIT_NAME, ROME_GIT_EMAIL),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The user's own global git config, as git finds it for Rome's process: the
 * file `GIT_CONFIG_GLOBAL` names, else the XDG one and `~/.gitconfig`, which
 * git reads in that order.
 */
export function userGlobalConfigs(env: NodeJS.ProcessEnv): string[] {
  if (env.GIT_CONFIG_GLOBAL) return [env.GIT_CONFIG_GLOBAL];
  const xdg = env.XDG_CONFIG_HOME
    ? join(env.XDG_CONFIG_HOME, "git", "config")
    : "~/.config/git/config";
  return [xdg, "~/.gitconfig"];
}

/** The include of Rome's author file, beside the config that includes it, so
 *  a profile that moves and a fork's copy each still read their own. */
const AUTHOR_FILE = "author";
const AUTHOR_INCLUDE = `\tpath = ${quoted(AUTHOR_FILE)}`;

/** The chat's global config's text: the user's own config, then Rome's author file. */
function sessionConfigText(userConfigs: readonly string[]): string {
  return [
    "# The global git config of one Rome chat. `git config --global` writes here,",
    "# and what it writes stays. The last include is Rome's: who this turn's",
    "# commits name. `git config --global --get` reads this file alone; add",
    "# --includes to see the identity the includes set.",
    "[include]",
    ...userConfigs.map((path) => `\tpath = ${quoted(path)}`),
    AUTHOR_INCLUDE,
    "",
  ].join("\n");
}

/** Writes `text` to `path` in one step, so git never reads half a file. */
function writeWhole(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

const CONFIG_FILE = "config";

/**
 * The chats' git configs under `root`: one folder per chat, by a hash of its
 * continuity key, each with its global config and its author file.
 */
export class ChatGitIdentities {
  private readonly chatsDir: string;
  private readonly userConfigs: readonly string[];

  constructor(root: string, env: NodeJS.ProcessEnv = process.env) {
    this.chatsDir = join(root, "chats");
    // A Rome started from one of its own chats' shells inherits that chat's
    // config, which must not include itself.
    const inherited = env.GIT_CONFIG_GLOBAL;
    this.userConfigs = userGlobalConfigs(
      inherited && this.owns(inherited) ? { ...env, GIT_CONFIG_GLOBAL: undefined } : env,
    );
  }

  /** Makes the folder the chats' configs go in, once at boot. */
  prepare(): void {
    mkdirSync(this.chatsDir, { recursive: true });
  }

  /**
   * The global config path for the chat with `continuityKey`, made now with
   * the guardian as author when it is missing, so the chat's shell never
   * reads a config that is not there.
   */
  configFor(continuityKey: string): string {
    const config = this.configPath(continuityKey);
    const dir = dirname(config);
    const author = join(dir, AUTHOR_FILE);
    if (!existsSync(config) || !existsSync(author)) {
      mkdirSync(dir, { recursive: true });
      if (!existsSync(author)) writeWhole(author, authorFileText({ kind: "guardian" }));
      if (!existsSync(config)) writeWhole(config, sessionConfigText(this.userConfigs));
    }
    return config;
  }

  /**
   * The global config of exact fork `forkSessionId` of the chat whose config
   * is `source`: a copy of the source's, with what its shell wrote, whose
   * last include is the fork's own author file, which names `author`. Never
   * the source's author file, which names whoever the source's turns act for.
   */
  forkConfig(source: string, forkSessionId: string, author: CommitAuthor): string {
    const config = this.configPath(`fork:${forkSessionId}`);
    const dir = dirname(config);
    mkdirSync(dir, { recursive: true });
    writeWhole(join(dir, AUTHOR_FILE), authorFileText(author));
    let text: string;
    try {
      text = readFileSync(source, "utf8");
    } catch {
      text = "";
    }
    // The copy's author include names the file beside the copy: the fork's.
    writeWhole(config, text.includes(AUTHOR_INCLUDE) ? text : sessionConfigText(this.userConfigs));
    return config;
  }

  /** Where the chat with `continuityKey` keeps its global config, made or not. */
  configPath(continuityKey: string): string {
    const name = createHash("sha256").update(continuityKey).digest("hex").slice(0, 32);
    return join(this.chatsDir, name, CONFIG_FILE);
  }

  /** Whether `config` is a chat's global config this one made. */
  owns(config: string): boolean {
    const path = resolve(config);
    return (
      path.startsWith(`${resolve(this.chatsDir)}${sep}`) && path.endsWith(`${sep}${CONFIG_FILE}`)
    );
  }

  /** Whether the author file beside the chat's global config `config` names `author`. */
  names(config: string, author: CommitAuthor): boolean {
    try {
      return (
        readFileSync(join(dirname(resolve(config)), AUTHOR_FILE), "utf8") === authorFileText(author)
      );
    } catch {
      return false;
    }
  }

  /**
   * Names `author` in the author file beside the chat's global config
   * `config`. A file that already names them is only marked used, so `prune`
   * keeps the chat, and a full disk stops only a turn whose author changes.
   */
  write(config: string, author: CommitAuthor): void {
    if (!this.owns(config)) return;
    const dir = dirname(resolve(config));
    const authorFile = join(dir, AUTHOR_FILE);
    if (existsSync(config) && this.names(config, author)) {
      const now = new Date();
      try {
        utimesSync(authorFile, now, now);
      } catch {
        // Only `prune` reads the time.
      }
      return;
    }
    mkdirSync(dir, { recursive: true });
    writeWhole(authorFile, authorFileText(author));
    if (!existsSync(config)) {
      writeWhole(config, sessionConfigText(this.userConfigs));
    }
  }

  /** Removes the folders of chats in which no turn ran for `maxAgeMs`. */
  prune(maxAgeMs: number, now = Date.now()): void {
    if (!existsSync(this.chatsDir)) return;
    for (const name of readdirSync(this.chatsDir)) {
      const dir = join(this.chatsDir, name);
      try {
        const written = statSync(join(dir, AUTHOR_FILE)).mtimeMs;
        if (now - written > maxAgeMs) rmSync(dir, { recursive: true, force: true });
      } catch {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}
