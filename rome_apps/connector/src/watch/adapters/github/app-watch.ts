// Following a repository through Rome's GitHub App instead of a repository
// webhook. When the guardian connected GitHub by repository, the app's events
// reach Rome through Rome Cloud's GitHub gateway, so a follow needs no admin
// access, only the app installed on the repository. Core holds the connection
// and calls the gateway (`core:github_app_watch`); this app hands it its GitHub
// path in the relay mailbox. Core signs with this app's webhook secret, which
// `ensureGithubWebhookSecret` mints and copies to core.

import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import {
  ensureGithubWebhookSecret,
  MISSING_RELAY_ERROR,
} from "../../../actions/connector-github-subscribe/index.js";
import { resolveRelayEndpointUrl } from "../../../api/relay-webhook.js";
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
  const run = (args: Record<string, unknown>) =>
    app.appContext.runAction(GITHUB_APP_WATCH_ACTION, { repo, ...args });
  let result;
  if (dryRun) {
    result = await run({ dryRun: true });
  } else {
    // The gateway keeps one URL for this Rome, and core moves every repository
    // it renews to the URL of the newest watch, so this replaces the mailbox's
    // URL with no name for them all.
    const depositUrl = await resolveRelayEndpointUrl(
      app.appContext.repositories.settings,
      "github",
    );
    if (!depositUrl) {
      // Without a mailbox nothing can arrive either way; say so only when this
      // path is the one that applies.
      const check = await run({ dryRun: true });
      if (check.status === "error" && check.error.startsWith(NOT_CONNECTED)) return null;
      return { ok: false, error: MISSING_RELAY_ERROR };
    }
    // Core sends the copy of the secret this call makes sure it has.
    await ensureGithubWebhookSecret(app);
    result = await run({ depositUrl });
  }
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
