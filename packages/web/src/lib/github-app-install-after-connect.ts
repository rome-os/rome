// Where the OAuth callback sends a browser that just connected Rome's GitHub
// App. The app reaches only the repositories it is installed on, and GitHub
// installs it on a page of its own, so a connect that reaches no installation
// goes straight on there: connecting and picking repositories is one trip, and
// the connection's card never shows in between.

import { fetchConnections, INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS } from "@/lib/connections-api";
import { getSetupState, isTerminalSetup, type SetupState } from "@/lib/setup-api";

/** How long the callback waits for the connect to finish and for GitHub to
 *  count the installations before it goes on to the card instead. */
const INSTALL_CHECK_LIMIT_MS = 10_000;

export interface InstallCheckOptions {
  limitMs?: number;
  intervalMs?: number;
  now?: () => number;
}

/**
 * Returns GitHub's install page when the connect `cid` finished and the
 * connected account reaches no installation, or null to go on to the card.
 *
 * The callback gets here while the setup is often still redeeming, so it reads
 * the setup until it ends. Then it reads the connection until its count is
 * known: core counts with the token the connection writes to GitHub's token
 * file just after it turns working, so the first reads come back unknown.
 *
 * Null when the setup did not end in this connection (failed, cancelled, or a
 * fix that reached another account), when a read fails, or when the count is
 * still unknown at the limit (GitHub not answering). The card then shows the
 * count and its install button, as it always has.
 */
export async function installPageAfterConnect(
  cid: string | undefined,
  returned: SetupState | undefined,
  options: InstallCheckOptions = {},
): Promise<string | null> {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS;
  const deadline = now() + (options.limitMs ?? INSTALL_CHECK_LIMIT_MS);

  let setup = returned ?? null;
  for (;;) {
    if (!setup || !isTerminalSetup(setup)) {
      // Null is a setup core does not know (or no setup to ask about): no
      // connect this page can vouch for.
      setup = cid ? await getSetupState(cid).catch(() => null) : null;
      if (!setup) return null;
    }
    if (isTerminalSetup(setup)) {
      if (setup.status !== "done" || setup.grant?.ended) return null;
      const connectionId = setup.grant?.connectionId;
      const connections = await fetchConnections().catch(() => null);
      if (!connections) return null;
      const connection = connections.find((view) =>
        connectionId ? view.id === connectionId : view.connectionKind === "github_app",
      );
      const installations = connection?.install?.installations;
      if (connection?.state === "working" && typeof installations === "number") {
        return installations === 0 ? (connection.install?.url ?? null) : null;
      }
    }
    if (now() + intervalMs > deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
