// Events of a repository through Rome's GitHub App. The app's webhook reaches
// the GitHub gateway Worker on Rome Cloud, which passes a repository's events
// to the instances following it. Following needs no repository webhook, so no
// admin access: the guardian's user access token only has to reach the
// repository through an installation of the app. Contract: rome-cloud
// docs/github-gateway.md.

import type { ActionResult } from "../../apps/actions/types.js";
import { cloudBearer } from "../../instance/instance-identity.js";
import { createLogger } from "../../logger.js";
import { readGithubAccessTokenFile } from "../oauth/provider-token-files.js";
import type { ConnectionRegistry } from "../registry.js";

/** Reserve the old settings key so the API cannot expose a pre-upgrade secret. */
export const GITHUB_APP_WATCHES_KEY = "githubAppWatches";

const log = createLogger("github-app-watch");

/** How long one call to the gateway may take; it reads GitHub twice. */
const REQUEST_TIMEOUT_MS = 30_000;

export interface GithubAppWatch {
  repo: string;
  depositUrl: string;
  depositSecret: string;
}

/** Where the watches are kept, so they can be renewed: the gateway keeps one for a day. */
export interface GithubAppWatchStore {
  keys(): string[];
  get(repo: string): GithubAppWatch | undefined;
  put(watch: GithubAppWatch): void;
  remove(repo: string): void;
}

/** How often the watches are sent again: four times within the gateway's one-day lease. */
export const GITHUB_APP_RENEW_INTERVAL_MS = 6 * 60 * 60_000;
const GITHUB_APP_RENEW_DELAY_MS = 60_000;

export interface GithubAppWatchDeps {
  /** The GitHub gateway Worker's origin (`config.githubGatewayUrl`). */
  gatewayUrl: string;
  connections: Pick<ConnectionRegistry, "find">;
  /** Keeps every repository that is followed, until it is stopped. */
  watches: GithubAppWatchStore;
  /** Where the gateway posts to; null while this Rome has no relay mailbox. */
  endpointUrl(): Promise<string | null>;
  /** The mailbox's URL with no name, which each kept watch records. */
  mailboxUrl(): Promise<string | null>;
  /** What the gateway signs its deposits with. */
  secret(): string;
  fetchImpl?: typeof fetch;
  /** The guardian's GitHub App user access token, from GitHub's token file. */
  readToken?: () => Promise<string | null>;
  bearer?: () => Promise<string | null>;
}

const NOT_CONNECTED_CODE = "github_app_not_connected:";

/** Whether GitHub is not connected by repository, so that repository webhooks apply. */
export const notByRepository = (result: ActionResult): boolean =>
  result.status === "error" && result.error.startsWith(NOT_CONNECTED_CODE);

const NOT_CONNECTED: ActionResult = {
  status: "error",
  error: `${NOT_CONNECTED_CODE} GitHub is not connected by repository. Use repository webhooks instead.`,
};

const BROKEN: ActionResult = {
  status: "error",
  error:
    "github_app_connection_broken: GitHub (by repository) needs reconnecting. Ask the guardian to reconnect GitHub in Settings → Connections.",
};

/** What a refusal from the gateway means, in words an agent can act on. */
function refusal(repo: string, status: number, body: Record<string, unknown> | null): string {
  const code = typeof body?.error === "string" ? body.error : `http_${status}`;
  switch (code) {
    case "not_installed": {
      const installUrl = typeof body?.installUrl === "string" ? body.installUrl : null;
      return `github_app_not_installed: Rome's GitHub App is not installed on ${repo}, or this GitHub account can't read it. Ask the guardian to install the app on the repository's owner and pick ${repo}${installUrl ? ` at ${installUrl}` : ""}, then follow again.`;
    }
    case "bad_user_token":
      return "github_app_connection_broken: GitHub refused this Rome's GitHub token. Ask the guardian to reconnect GitHub in Settings → Connections.";
    case "invalid_token":
      return "github_app_unavailable: Rome Cloud did not accept this Rome. Link it again in Settings.";
    default:
      return `github_app_unavailable: Rome's GitHub service answered ${status || "nothing"} (${code}). Try again later.`;
  }
}

export type GithubAppWatches = ReturnType<typeof createGithubAppWatches>;

/**
 * The repositories whose events come through Rome's GitHub App. A watch lasts a
 * day at the gateway, and a subscription or a wait made once must keep working,
 * so every one is kept and renewed until it is stopped, as a repository webhook
 * lasts until it is removed.
 */
export function createGithubAppWatches(deps: GithubAppWatchDeps) {
  const { watches } = deps;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const readToken = deps.readToken ?? readGithubAccessTokenFile;
  const bearer = deps.bearer ?? cloudBearer;

  type Call =
    | { kind: "stop"; repo: string }
    | { kind: "check"; repo: string }
    | ({ kind: "watch" } & GithubAppWatch);

  /** One call to the gateway, for the connected GitHub App grant. */
  async function call(input: Call): Promise<ActionResult> {
    const github = deps.connections.find("github_app").filter((c) => c.state() !== null);
    if (github.length === 0) return NOT_CONNECTED;
    // A broken grant is still the GitHub connection in use: it needs a reconnect,
    // not a switch to repository webhooks and the whole-account connection.
    if (!github.some((connection) => connection.state() === "working")) return BROKEN;
    const userToken = await readToken();
    if (!userToken) return NOT_CONNECTED;
    const instanceToken = await bearer();
    if (!instanceToken)
      return {
        status: "error",
        error: "github_app_unavailable: This Rome is not linked to Rome Cloud.",
      };
    const { repo } = input;
    let response: Response;
    try {
      response = await fetchImpl(new URL("/v1/watch", deps.gatewayUrl), {
        method: input.kind === "stop" ? "DELETE" : "POST",
        headers: {
          Authorization: `Bearer ${instanceToken}`,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        cache: "no-store",
        body: JSON.stringify(
          input.kind === "stop"
            ? { repo }
            : input.kind === "check"
              ? { repo, userToken, dryRun: true }
              : {
                  repo,
                  depositUrl: input.depositUrl,
                  depositSecret: input.depositSecret,
                  userToken,
                },
        ),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { status: "error", error: refusal(repo, 0, null) };
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) return { status: "error", error: refusal(repo, response.status, body) };
    return { status: "ok", data: body ?? {} };
  }

  // Serialize gateway calls so a renewal cannot undo a concurrent stop.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    /** Checks that the repository can be followed, and records nothing. */
    check: (repo: string): Promise<ActionResult> => call({ kind: "check", repo }),

    /** Follows the repository, and keeps it under GitHub's spelling. */
    follow: (repo: string, depositUrl: string): Promise<ActionResult> =>
      inTurn(async () => {
        const depositSecret = deps.secret();
        const result = await call({ kind: "watch", repo, depositUrl, depositSecret });
        if (result.status === "ok") {
          const canonical = (result.data as { repo?: unknown }).repo;
          watches.put({
            repo: typeof canonical === "string" ? canonical : repo,
            // For an older Rome, after a downgrade: it renews with these, and takes
            // GitHub's events on the mailbox's URL with no name.
            depositUrl: (await deps.mailboxUrl()) ?? depositUrl,
            depositSecret,
          });
        }
        return result;
      }),

    stop: (repo: string): Promise<ActionResult> =>
      inTurn(async () => {
        const result = await call({ kind: "stop", repo });
        // Not connected by repository, nothing at the gateway is left to stop,
        // and a later reconnect must not bring the repository back.
        if (result.status === "ok" || notByRepository(result)) watches.remove(repo);
        return result;
      }),

    /** Sends every kept watch to the gateway again, with the URL and secret of now. */
    async renew(): Promise<void> {
      for (const key of watches.keys()) {
        await inTurn(async () => {
          // Only while still kept: a stop may have ended it since the list was read.
          const repo = watches.get(key)?.repo;
          const depositUrl = await deps.endpointUrl();
          if (!repo || !depositUrl) return;
          const result = await call({
            kind: "watch",
            repo,
            depositUrl,
            depositSecret: deps.secret(),
          });
          if (result.status === "error" && !notByRepository(result))
            log.warn("github app watch not renewed", { repo, error: result.error });
        });
      }
    },
  };
}

/** Renew the kept watches a minute after boot, then every six hours. Returns a
 *  stop function for shutdown. */
export function startGithubAppWatchRenewal(renew: () => Promise<void>): () => void {
  const run = () => {
    void renew().catch((error: unknown) =>
      log.warn("github app watch renewal failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  const first = setTimeout(run, GITHUB_APP_RENEW_DELAY_MS);
  first.unref?.();
  const every = setInterval(run, GITHUB_APP_RENEW_INTERVAL_MS);
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
