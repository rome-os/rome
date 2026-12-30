// Where the OAuth callback sends a browser that just connected Rome's GitHub
// App. The app reaches only the repositories it is installed on, and GitHub
// installs it on a page of its own, so a connect that reaches no installation
// goes straight on there: connecting and picking repositories is one trip.

import { type ReturnLeg, type SetupReturnResult, submitSetupReturn } from "@/lib/setup-api";

/** How long the callback waits for the connect to finish and for GitHub to
 *  count the installations. */
const INSTALL_CHECK_LIMIT_MS = 10_000;
const INSTALL_CHECK_INTERVAL_MS = 500;

export interface InstallCheckOptions {
  limitMs?: number;
  intervalMs?: number;
}

/** Where the callback goes after a connect of Rome's GitHub App: GitHub's
 *  install page, the failure to show, or null to end on the callback. */
export type AfterConnect = { install: string } | { failed: string } | null;

/**
 * Returns GitHub's install page when the connect that `returned` answers for
 * finished and the connected account reaches no installation.
 *
 * The callback gets here while the setup is often still redeeming, so it
 * delivers `leg` again until core says how the connect ended. A repeated leg
 * changes nothing, and core answers it without a dashboard session, which the
 * system browser and the iOS app's sign-in sheet do not have.
 *
 * Null when the setup did not end in a connection, when a read fails, or at
 * the limit, even with a read still pending.
 */
export function installPageAfterConnect(
  leg: ReturnLeg,
  returned: SetupReturnResult,
  options: InstallCheckOptions = {},
): Promise<AfterConnect> {
  const { intervalMs = INSTALL_CHECK_INTERVAL_MS, limitMs = INSTALL_CHECK_LIMIT_MS } = options;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      over = true;
      resolve(null);
    }, limitMs);
  });

  async function check(): Promise<AfterConnect> {
    let now = returned;
    while (!over && now.matched) {
      const { state, installPage } = now;
      if (state?.status === "failed") return { failed: state.reason };
      if (state?.status === "cancelled") return null;
      if (installPage !== undefined) return installPage ? { install: installPage } : null;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      if (!over) now = await submitSetupReturn(leg);
    }
    return null;
  }

  return Promise.race([check(), limit]).finally(() => clearTimeout(timer));
}
