// Following a repository through Rome's GitHub App instead of a repository
// webhook. When the guardian connected GitHub by repository, the app's events
// reach Rome through Rome Cloud's GitHub gateway, so a follow needs no admin
// access, only the app installed on the repository. Core holds the connection
// and calls the gateway with its own mailbox and signing secret.

import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import type { EnsureOutcome } from "../../types.js";

export const GITHUB_APP_WATCH_ACTION = "core:github_app_watch";
const NOT_CONNECTED = "github_app_not_connected:";

/**
 * Check, or start, the repository's events through Rome's GitHub App. Null when
 * GitHub is not connected by repository: the caller then uses a repository
 * webhook. A dry run only checks the repository can be followed.
 */
export async function ensureGithubAppWatch(
  app: AppActionRuntimeDeps,
  repo: string,
  dryRun: boolean,
  /** Refuse a spelling GitHub's events never carry. A follow and a wait filter on
   *  `repository.full_name`, which compares exactly; a subscription has no filter. */
  checkSpelling = true,
): Promise<EnsureOutcome | null> {
  const result = await app.appContext.runAction(
    GITHUB_APP_WATCH_ACTION,
    dryRun ? { repo, dryRun: true } : { repo },
  );
  if (result.status === "error") {
    return result.error.startsWith(NOT_CONNECTED) ? null : { ok: false, error: result.error };
  }
  if (result.status !== "ok") {
    return { ok: false, error: `${GITHUB_APP_WATCH_ACTION} did not finish (${result.status}).` };
  }
  // A filter compares exactly, and events carry GitHub's spelling. A watch a real
  // call started is kept under GitHub's spelling, so a retry with it reuses it.
  const canonical = (result.data as { repo?: unknown } | undefined)?.repo;
  if (checkSpelling && typeof canonical === "string" && canonical !== repo) {
    return {
      ok: false,
      error: `GitHub spells ${repo} as ${canonical}. Filter repository.full_name on "${canonical}"; events carry that exact value.`,
    };
  }
  return { ok: true, subscription: dryRun ? "inactive" : "created" };
}
