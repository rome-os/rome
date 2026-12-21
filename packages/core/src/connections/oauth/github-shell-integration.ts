import { spawn } from "node:child_process";
import type { ProfileRecord, SecretRecord } from "../types.js";
import { createLogger } from "../../logger.js";
import { GITHUB_PROVIDERS, type OAuthProvider } from "./oauth-providers.js";
import { readGithubAccessTokenFile } from "./provider-token-files.js";

const log = createLogger("github-shell-integration");

function getGhAuthEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH_PROMPT_DISABLED: "1",
  };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
}

/** Run `gh` or `git` and resolve with its stdout. */
async function runCli(command: "gh" | "git", args: string[], stdin?: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, {
      env: getGhAuthEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    };
    timeout = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error(`${command} ${args.join(" ")} timed out.`));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      finish(error);
    });
    child.on("close", (code) => {
      if (code === 0) {
        finish();
        return;
      }

      finish(new Error(stderr.trim() || `${command} ${args.join(" ")} exited with ${code}.`));
    });

    child.stdin.end(stdin);
  });
}

async function configurePersistentGithubCliAuth(accessToken: string): Promise<void> {
  await runCli(
    "gh",
    ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"],
    `${accessToken}\n`,
  );
  await runCli("gh", ["auth", "setup-git", "--hostname", "github.com"]);
}

/** The commit identity GitHub attributes to the connected user: their login and
 *  the noreply address `<id>+<login>@users.noreply.github.com`, which never
 *  exposes a real email. Null when the grant profile lacks the id or login. */
function githubNoreplyIdentity(profile: ProfileRecord): Record<string, string> | null {
  const { subject, login } = profile;
  if (typeof subject !== "string" || !/^\d+$/.test(subject)) return null;
  if (typeof login !== "string" || !login) return null;
  return {
    "user.name": login,
    "user.email": `${subject}+${login}@users.noreply.github.com`,
  };
}

/** Fill in the global git identity from the GitHub grant, key by key, only
 *  where it is unset: an identity the user set themselves always wins. */
async function configureGitIdentity(profile: ProfileRecord): Promise<void> {
  const identity = githubNoreplyIdentity(profile);
  if (!identity) return;
  for (const [key, value] of Object.entries(identity)) {
    // `git config --get` exits 1 when the key is unset. `--includes` reads an
    // identity kept in an included file too, which `--global` skips by default.
    const current = await runCli("git", ["config", "--global", "--includes", "--get", key]).catch(
      () => "",
    );
    if (current.trim()) continue;
    await runCli("git", ["config", "--global", key, value]);
  }
}

async function clearPersistentGithubCliAuth(): Promise<void> {
  // `gh auth logout` has no `--yes` flag; with prompts disabled it logs out
  // without asking.
  await runCli("gh", ["auth", "logout", "--hostname", "github.com"]);
}

async function tryConfigurePersistentGithubCliAuth(accessToken: string): Promise<void> {
  try {
    await configurePersistentGithubCliAuth(accessToken);
  } catch (error) {
    log.warn("failed to persist GitHub CLI auth", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The token gh is logged in with, or "" when none or gh is missing. */
async function githubCliToken(): Promise<string> {
  const held = await runCli("gh", ["auth", "token", "--hostname", "github.com"]).catch(() => "");
  return held.trim();
}

/** Logs gh out of another token before logging in, so gh holds at most one
 *  account: a failed login leaves no account the token file no longer holds,
 *  and a plain `gh auth logout` never has two accounts to choose from. */
async function retireOtherGithubCliAuth(accessToken: string): Promise<void> {
  const held = await githubCliToken();
  if (held && held !== accessToken) await tryClearPersistentGithubCliAuth();
}

async function tryConfigureGitIdentity(profile: ProfileRecord): Promise<void> {
  try {
    await configureGitIdentity(profile);
  } catch (error) {
    log.warn("failed to set the git identity from GitHub", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function tryClearPersistentGithubCliAuth(): Promise<void> {
  try {
    await clearPersistentGithubCliAuth();
  } catch (error) {
    log.warn("failed to clear GitHub CLI auth", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Configure the in-container `gh`/`git` CLI for the guardian's GitHub OAuth
 * token, read from the grant's secret `material`. Both GitHub connections do
 * this: a GitHub App user access token works with `gh` and `git` like an OAuth
 * app token, and each renewal configures the new one. It also fills in an unset
 * global git identity from the grant's `profile`, so commits show as the
 * connected user. This is GitHub's
 * provider-specific shell concern only; the on-disk token file the shell wrappers
 * and the connector read is owned separately by `provider-token-files.ts`
 * (`syncProviderTokenFile`), so the custody hook runs both.
 */
export async function syncGithubShellIntegrationForProvider(
  provider: OAuthProvider,
  material: SecretRecord,
  profile: ProfileRecord,
): Promise<void> {
  if (!GITHUB_PROVIDERS.has(provider)) {
    return;
  }

  const accessToken = material.accessToken?.trim();
  if (!accessToken) {
    await tryClearPersistentGithubCliAuth();
    return;
  }

  await retireOtherGithubCliAuth(accessToken);
  await tryConfigurePersistentGithubCliAuth(accessToken);
  await tryConfigureGitIdentity(profile);
}

/** Logs gh out only of the token Rome keeps in GitHub's token file, so a gh
 *  login someone made themselves survives. Runs before that file is removed. */
export async function clearGithubShellIntegrationForProvider(
  provider: OAuthProvider,
): Promise<void> {
  if (!GITHUB_PROVIDERS.has(provider)) {
    return;
  }

  const kept = await readGithubAccessTokenFile().catch(() => null);
  if (!kept || (await githubCliToken()) !== kept) return;
  await tryClearPersistentGithubCliAuth();
}
