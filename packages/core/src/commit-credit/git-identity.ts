// The git identity of each chat's agent: who the commits it makes name as
// their author. Every chat's shell reads its own global git config
// (GIT_CONFIG_GLOBAL), which includes the user's own and, last, an author file
// that Rome rewrites at the start of each turn for whoever the turn acts for.
// Git reads its config again for every command, so a chat whose turns come
// from different people names each one in turn. The same file points git at
// Rome's hooks, which name Rome as co-author on every model's commits. Rule:
// docs/adrs/commit-author-follows-who-asked.md.

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

/** Rome as a git identity: the author of commits no one person asked for,
 *  and the co-author of the rest. */
export const ROME_GIT_NAME = "Rome OS";
export const ROME_GIT_EMAIL = "noreply@romeos.cc";
export const ROME_CO_AUTHOR_TRAILER = `Co-Authored-By: ${ROME_GIT_NAME} <${ROME_GIT_EMAIL}>`;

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
export function authorFileText(author: CommitAuthor, hooksDir: string): string {
  const lines = [
    "# Rome rewrites this file at the start of each turn: who the commits of",
    "# that turn name. Your own settings go in the chat's global config.",
    "[core]",
    `\thooksPath = ${quoted(hooksDir)}`,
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

/** The chat's global config's text: the user's own config, then Rome's author file. */
function sessionConfigText(authorFile: string): string {
  return [
    "# The global git config of one Rome chat. `git config --global` writes here,",
    "# and what it writes stays. The last include is Rome's: who this turn's",
    "# commits name.",
    "[include]",
    "\tpath = ~/.config/git/config",
    "\tpath = ~/.gitconfig",
    `\tpath = ${quoted(authorFile)}`,
    "",
  ].join("\n");
}

/** Every hook git runs, the server-side ones too for a push to a repository
 *  on this machine. Rome's hooks dir stands in for the hooks git would run
 *  otherwise, so each runs the hook of its name from there. */
const HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "post-index-change",
  "reference-transaction",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "push-to-checkout",
] as const;

const RUN_OWN_HOOK = `# Rome's hooks stand in for the ones git would run otherwise while Rome's agent
# works, so each first runs the hook of its name from there: the user's own
# global hooks folder when their config names one, else the repository's.
name="$(basename "$0")"
dir="$(git config --file "$HOME/.gitconfig" --get core.hooksPath 2>/dev/null ||
  git config --file "\${XDG_CONFIG_HOME:-$HOME/.config}/git/config" --get core.hooksPath 2>/dev/null)"
case "$dir" in
  "") dir="$(git rev-parse --git-common-dir 2>/dev/null)/hooks" ;;
  "~/"*) dir="$HOME/\${dir#"~/"}" ;;
esac
own="$dir/$name"
if [ -x "$own" ]; then "$own" "$@" || exit $?; fi`;

const CO_AUTHOR_LINE = ROME_CO_AUTHOR_TRAILER.toLowerCase();

/** The text of hook `name`. `prepare-commit-msg` runs even under `--no-verify`,
 *  so it is the one that names Rome as co-author, and drops that line when
 *  Rome is the author itself. */
export function hookText(name: (typeof HOOK_NAMES)[number]): string {
  if (name !== "prepare-commit-msg") return `#!/bin/sh\n${RUN_OWN_HOOK}\n`;
  return `#!/bin/sh
${RUN_OWN_HOOK}
msg="$1"
[ "$2" = merge ] && exit 0
[ -f "$msg" ] || exit 0
case "$(git var GIT_AUTHOR_IDENT 2>/dev/null)" in
  *"<${ROME_GIT_EMAIL}>"*)
    # Rome is the author, so it is no co-author too.
    grep -iv '^${CO_AUTHOR_LINE}$' "$msg" > "$msg.rome" || true
    mv "$msg.rome" "$msg"
    ;;
  *)
    git interpret-trailers --in-place --if-exists addIfDifferent \\
      --trailer "${ROME_CO_AUTHOR_TRAILER}" "$msg" || true
    ;;
esac
exit 0
`;
}

/** Writes `text` to `path` in one step, so git never reads half a file. */
function writeWhole(path: string, text: string, mode?: number): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text, mode === undefined ? undefined : { mode });
  if (mode !== undefined) chmodSync(temp, mode);
  renameSync(temp, path);
}

const AUTHOR_FILE = "author";
const CONFIG_FILE = "config";

/**
 * The chats' git configs under `root`: one folder per chat, by a hash of its
 * continuity key, each with its global config and its author file, beside one
 * hooks folder they share.
 */
export class ChatGitIdentities {
  readonly hooksDir: string;
  private readonly chatsDir: string;

  constructor(private readonly root: string) {
    this.hooksDir = join(root, "hooks");
    this.chatsDir = join(root, "chats");
  }

  /** Writes the hooks, once at boot: a Rome upgrade may change them. */
  prepare(): void {
    mkdirSync(this.hooksDir, { recursive: true });
    for (const name of HOOK_NAMES) writeWhole(join(this.hooksDir, name), hookText(name), 0o755);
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
      if (!existsSync(author))
        writeWhole(author, authorFileText({ kind: "guardian" }, this.hooksDir));
      if (!existsSync(config)) writeWhole(config, sessionConfigText(author));
    }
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

  /** Names `author` in the author file beside the chat's global config `config`. */
  write(config: string, author: CommitAuthor): void {
    if (!this.owns(config)) return;
    const dir = dirname(resolve(config));
    mkdirSync(dir, { recursive: true });
    writeWhole(join(dir, AUTHOR_FILE), authorFileText(author, this.hooksDir));
    if (!existsSync(config)) writeWhole(config, sessionConfigText(join(dir, AUTHOR_FILE)));
  }

  /** Removes the folders of chats whose author file no turn wrote for `maxAgeMs`. */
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
