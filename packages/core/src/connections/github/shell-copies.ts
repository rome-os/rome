// Copies of the GitHub accounts' tokens for `gh` and `git` in Rome's shell, which cannot
// read the connections: a file for each account, and gh's own login. Rome renews the
// tokens, so the copies follow each change that the connections save.

import { keepCopies } from "../credential-copies.js";
import {
  clearGithubShellIntegrationForProvider,
  syncGithubShellIntegrationForProvider,
} from "../oauth/github-shell-integration.js";
import { GITHUB_PROVIDERS } from "../oauth/oauth-providers.js";
import {
  clearProviderTokenFile,
  githubTokenUsage,
  syncOtherGithubTokenFiles,
  syncProviderTokenFile,
} from "../oauth/provider-token-files.js";
import type { ConnectionRegistry } from "../registry.js";
import type { ConnectionsRepository } from "../repository.js";
import type { Connection } from "../types.js";

const GITHUB_KINDS: ReadonlySet<string> = GITHUB_PROVIDERS;

/** Keeps the tokens of both GitHub connections where `gh` and `git` read them. Both use
 *  the account connected first. The others each have a token file beside its. */
export const keepGithubShellCopies = (
  registry: Pick<ConnectionRegistry, "onCredentialsChanged">,
  saved: Pick<ConnectionsRepository, "all">,
): void =>
  keepCopies(registry, saved, GITHUB_KINDS, {
    // The token files come first, so their readers need not wait on gh, which can take
    // seconds to log in.
    async sync([{ material, account }, ...others]) {
      if (!material) await clearGithubShellIntegrationForProvider("github");
      await syncProviderTokenFile("github", material ?? {});
      await syncOtherGithubTokenFiles(others);
      if (material) await syncGithubShellIntegrationForProvider("github", material, account);
    },
    // gh is logged out only of the token that the file holds, so the file goes last.
    async clear() {
      await clearGithubShellIntegrationForProvider("github");
      await clearProviderTokenFile("github");
      await syncOtherGithubTokenFiles([]);
    },
  });

/** What an agent has to know to use each GitHub account with `gh` and `git`, by its
 *  connection's id. An account that needs no words is not in it. */
export function githubShellUse(
  connections: readonly Pick<Connection, "id" | "connectionKind" | "account" | "state">[],
): Map<string, string> {
  const accounts = connections.filter(
    (each) => GITHUB_KINDS.has(each.connectionKind) && each.state() !== null,
  );
  const words = githubTokenUsage(
    accounts.map((each) => ({ account: each.account, works: each.state() === "working" })),
  );
  return new Map(accounts.flatMap(({ id }, index) => (words[index] ? [[id, words[index]]] : [])));
}
