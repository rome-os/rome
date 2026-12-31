import { chmod, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CopiedAccount } from "../credential-copies.js";
import type { Account, SecretRecord } from "../types.js";
import { createLogger } from "../../logger.js";
import type { OAuthProvider } from "./oauth-providers.js";

const log = createLogger("provider-token-files");

/**
 * The single runtime owner of on-disk provider OAuth token files.
 *
 * GitHub's credential must be shared with a consumer that can't read core's
 * grant ledger: the in-container shell `gh`/`git` wrappers. The sanctioned
 * channel for that is a file on the shared `/run/rome` tmpfs, and its contents are a pure
 * function of grant state: the keeper of the copies (`../github/shell-copies.ts`) drives
 * `syncProviderTokenFile` / `clearProviderTokenFile` after each committed save, so the
 * atomic-write discipline and the on-disk shape both live in exactly one place.
 */

const DEFAULT_TOKEN_DIR = "/run/rome";

// `${path}.<pid>.<n>.tmp` — unique per process and per call so two concurrent
// writers (or a stale temp from a prior crash) can never collide on one path.
let tempCounter = 0;

/**
 * Resolve a provider's token-file path. The default is
 * `/run/rome/<provider>-oauth-token`; an env override `ROME_<PROVIDER>_TOKEN_FILE`
 * redirects it (used in tests, and shared with the shell, which reads the
 * same `ROME_GITHUB_TOKEN_FILE` override).
 */
export function getProviderTokenFilePath(provider: OAuthProvider): string {
  // Both GitHub connections write GitHub's one file, the one `gh` and
  // `git` read. It holds the token of the account connected first.
  const file = provider === "github_app" ? "github" : provider;
  const override = process.env[`ROME_${file.toUpperCase()}_TOKEN_FILE`]?.trim();
  return override || `${DEFAULT_TOKEN_DIR}/${file}-oauth-token`;
}

/**
 * Render a provider's grant material to its on-disk contents, or `null`
 * when there is no usable credential (→ the file is cleared) or the provider
 * shares no file. The trailing newline keeps the `github` line byte-compatible
 * with what the shell wrapper already strips on read.
 *
 * On-disk shape per provider:
 * - `github` and `github_app`: a single bare access-token line
 *   (`material.accessToken`), in GitHub's one file.
 * - any other provider (e.g. `google`): no file consumer today → `null`.
 */
function serializeProviderTokenFile(
  provider: OAuthProvider,
  material: SecretRecord,
): string | null {
  switch (provider) {
    case "github":
    case "github_app": {
      const accessToken = material.accessToken?.trim();
      return accessToken ? `${accessToken}\n` : null;
    }
    default:
      return null;
  }
}

async function writeFileAtomic(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o770 });
  // Write to a unique temp sibling then rename, so a concurrent reader (the shell
  // wrapper reads the file fresh per `gh`/`git` call) never catches a partial or
  // empty file mid-update.
  const tmp = `${path}.${process.pid}.${++tempCounter}.tmp`;
  try {
    await writeFile(tmp, contents, { mode: 0o640 });
    await chmod(tmp, 0o640);
    await rename(tmp, path);
  } catch (error) {
    // Never leave token contents at the predictable temp path if chmod/rename
    // fails partway. Best-effort unlink; surface the original failure.
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

/**
 * Write (or, when the material carries no usable credential, clear) a provider's
 * on-disk token file. The single write path for every provider's token file.
 */
export async function syncProviderTokenFile(
  provider: OAuthProvider,
  material: SecretRecord,
): Promise<void> {
  const path = getProviderTokenFilePath(provider);
  const contents = serializeProviderTokenFile(provider, material);
  if (contents === null) {
    await unlinkIfPresent(path);
    return;
  }
  await writeFileAtomic(path, contents);
  log.debug("wrote provider token file", { provider });
}

/** Remove a provider's on-disk token file (disconnect). Missing file is fine. */
export async function clearProviderTokenFile(provider: OAuthProvider): Promise<void> {
  await unlinkIfPresent(getProviderTokenFilePath(provider));
}

/** Holds the token of each GitHub account that is not the default, and nothing else. It is
 *  there while Rome has such an account, working or not. The shell wrapper reads it too. */
const otherGithubTokensDir = () => `${getProviderTokenFilePath("github")}.others`;

/** The file of one of them there, or null for an account whose login is not known. */
function otherGithubTokenName(account?: Partial<Account>): string | null {
  const login = account?.handle;
  return login && /^[\w-]+$/.test(login) ? login.toLowerCase() : null;
}

/** Makes the token files of the accounts that are not the default those of `accounts`. */
export async function syncOtherGithubTokenFiles(accounts: readonly CopiedAccount[]): Promise<void> {
  const files = new Map<string, string>();
  for (const { material, account } of accounts) {
    const name = otherGithubTokenName(account);
    const contents = material && serializeProviderTokenFile("github", material);
    if (name && contents) files.set(name, contents);
  }
  const dir = otherGithubTokensDir();
  if (accounts.length === 0) return rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o770 });
  for (const [name, contents] of files) await writeFileAtomic(join(dir, name), contents);
  const names = await readdir(dir);
  for (const name of names) if (!files.has(name)) await unlinkIfPresent(join(dir, name));
}

/** How an agent uses each of `accounts` with `gh` and `git`. One account needs no words, and
 *  one that does not work has no token. The command must not run when its file is gone:
 *  with an empty GH_TOKEN it would act as the default account. */
export function githubTokenUsage(
  accounts: readonly { account?: Partial<Account>; works: boolean }[],
): (string | null)[] {
  if (accounts.length < 2) return accounts.map(() => null);
  return accounts.map(({ account, works }, index) => {
    if (!works) return null;
    if (index === 0) return "`gh` and `git` use it by default";
    const name = otherGithubTokenName(account);
    return (
      name &&
      `run each \`gh\` and \`git\` as it by reading its token anew, for example: token=$(cat "${join(otherGithubTokensDir(), name)}") && GH_TOKEN=$token gh pr list`
    );
  });
}

/**
 * Read the GitHub access token from its on-disk token file — the
 * copy the shell's `gh`/`git` also read. The file is a bare access-token
 * line, returned trimmed.
 *
 * An absent file (ENOENT) → `null`: the grant is not connected, degraded, or
 * pre-boot, and the caller treats it as "no token" and fails cleanly. An empty
 * file → `null` for the same reason. Any other read error (permission, I/O) is a
 * real fault and surfaces. Honors the `ROME_GITHUB_TOKEN_FILE` override via
 * `getProviderTokenFilePath`.
 */
export async function readGithubAccessTokenFile(): Promise<string | null> {
  let contents: string;
  try {
    contents = await readFile(getProviderTokenFilePath("github"), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return contents.trim() || null;
}
