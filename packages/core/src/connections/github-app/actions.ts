// Events of a repository through Rome's GitHub App. The app's webhook reaches
// the GitHub gateway Worker on Rome Cloud, which passes a repository's events
// to the instances following it. Following needs no repository webhook, so no
// admin access: the guardian's user access token only has to reach the
// repository through an installation of the app. Contract: rome-cloud
// docs/github-gateway.md.

import { z } from "zod";
import type { ActionRegistry, ActionResult } from "../../apps/actions/types.js";
import { cloudBearer } from "../../instance/instance-identity.js";
import { createLogger } from "../../logger.js";
import { readGithubAccessTokenFile } from "../oauth/provider-token-files.js";
import type { ConnectionRegistry } from "../registry.js";

export const GITHUB_APP_WATCH_ACTION = "core:github_app_watch";
/** The setting that keeps the watches to renew. */
export const GITHUB_APP_WATCHES_KEY = "githubAppWatches";
/** The key GitHub deliveries to this Rome are signed with. The Connector mints
 *  it and copies it here; only core:github_app_watch sends it. */
export const GITHUB_APP_DEPOSIT_SECRET_KEY = "githubAppDepositSecret";

const log = createLogger("github-app-watch");

/** How long one call to the gateway may take; it reads GitHub twice. */
const REQUEST_TIMEOUT_MS = 30_000;

const watchFields = {
  repo: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be 'owner/name'"),
  /** Only check that the repository can be followed; record nothing. */
  dryRun: z.boolean().optional(),
  /** Stop receiving the repository's events. */
  stop: z.boolean().optional(),
};

/** What callers are told the action takes. */
const watchInputSchema = z.object(watchFields).strict();

/** What the action parses. Older Connector builds still send `depositUrl` and
 *  `depositSecret`; both are accepted and ignored, so a caller never picks where
 *  deliveries go or the key they are signed with. */
const watchSchema = z
  .object({
    ...watchFields,
    depositUrl: z.string().optional(),
    depositSecret: z.string().optional(),
  })
  .strict();

/** A repository this Rome receives through the app, as last sent to the gateway. */
export interface GithubAppWatch {
  repo: string;
  depositUrl: string;
  depositSecret: string;
}

/** Where the watches are kept, so they can be renewed: the gateway keeps one for a day. */
export interface GithubAppWatchStore {
  get(): Promise<GithubAppWatch[]>;
  set(watches: GithubAppWatch[]): Promise<void>;
}

/** How often the watches are sent again: four times within the gateway's one-day lease. */
export const GITHUB_APP_RENEW_INTERVAL_MS = 6 * 60 * 60_000;
const GITHUB_APP_RENEW_DELAY_MS = 60_000;

export interface GithubAppActionOptions {
  /** The GitHub gateway Worker's origin (`config.githubGatewayUrl`). */
  gatewayUrl: string;
  fetchImpl?: typeof fetch;
  /** The guardian's GitHub App user access token, from GitHub's token file. */
  readToken?: () => Promise<string | null>;
  bearer?: () => Promise<string | null>;
  /** Keeps every watch the action starts, and drops it when it stops. */
  watches: GithubAppWatchStore;
  /** Reads {@link GITHUB_APP_DEPOSIT_SECRET_KEY}. */
  depositSecret: () => Promise<string | null>;
  /** Writes {@link GITHUB_APP_DEPOSIT_SECRET_KEY} only while it is empty, so a
   *  key the Connector copied stays. */
  keepDepositSecret: (secret: string) => Promise<void>;
  /** The URL the gateway posts this Rome's GitHub events to: the Connector's
   *  `github` endpoint in the relay mailbox. Null when this Rome has no mailbox. */
  depositUrl: () => Promise<string | null>;
}

const NOT_CONNECTED: ActionResult = {
  status: "error",
  error:
    "github_app_not_connected: GitHub is not connected by repository. Use repository webhooks instead.",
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

const WATCH_CONFIG = {
  name: GITHUB_APP_WATCH_ACTION,
  type: "system",
  description:
    "Receive, or stop receiving, a GitHub repository's events through Rome's GitHub App, without a repository webhook. Events go to this Rome's relay mailbox, signed with the key this Rome keeps. Only when GitHub is connected by repository; github_app_not_connected means it is not, and repository webhooks apply. github_app_not_installed means the app is not installed on that repository: ask the guardian to install it there. The connector calls this when it follows a repository; agents normally use the connector's follow instead.",
  complexity: "simple",
  speed: "moderate",
  reliability: "high",
  sideEffects: "write",
} as const;

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Register `core:github_app_watch`, and return `renew`, which sends every kept
 * watch to the gateway again. A watch lasts a day at the gateway, and a
 * subscription or a wait made once must keep working, so every watch the action
 * starts is kept and renewed until it is stopped, as a repository webhook lasted
 * until it was removed.
 */
export function registerGithubAppActions(
  actions: Pick<ActionRegistry, "register">,
  connections: Pick<ConnectionRegistry, "find">,
  options: GithubAppActionOptions,
): { renew: () => Promise<void> } {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const readToken = options.readToken ?? readGithubAccessTokenFile;
  const bearer = options.bearer ?? cloudBearer;

  type Call =
    | { kind: "stop"; repo: string }
    | { kind: "check"; repo: string }
    | ({ kind: "watch" } & GithubAppWatch);

  /** One call to the gateway, for the connected GitHub App grant. */
  async function call(input: Call): Promise<ActionResult> {
    const github = connections.find("github_app").filter((c) => c.state() !== null);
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
      response = await fetchImpl(new URL("/v1/watch", options.gatewayUrl), {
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

  // Starts, stops and renewals take turns: each reads the whole list and
  // writes it back, so two at once would lose one, and a renewal must never
  // send a watch a stop has just ended. Core runs in one process.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };
  const edit = async (fn: (watches: GithubAppWatch[]) => GithubAppWatch[]) =>
    options.watches.set(fn(await options.watches.get()));
  const without = (repo: string) => (watches: GithubAppWatch[]) =>
    watches.filter((w) => !sameRepo(w.repo, repo));
  // Before the Connector has copied its key, the kept watches carry it: until
  // then the Connector sent its key with every watch. The last watch is the
  // newest that succeeded, so it holds the key the Connector checks. That key
  // is kept as this Rome's, so stopping the newest watch cannot bring back an
  // older watch's key.
  const currentSecret = async (): Promise<string | null> => {
    const kept = await options.depositSecret();
    if (kept) return kept;
    const newest = (await options.watches.get()).at(-1)?.depositSecret;
    if (!newest) return null;
    await options.keepDepositSecret(newest);
    // A key the Connector copied meanwhile wins over the watch's.
    return (await options.depositSecret()) || newest;
  };

  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchInputSchema),
    async execute(args) {
      const parsed = watchSchema.safeParse(args);
      if (!parsed.success) return { status: "error", error: parsed.error.issues[0].message };
      const { repo, dryRun, stop } = parsed.data;
      if (stop) {
        return inTurn(async () => {
          const result = await call({ kind: "stop", repo });
          // Not connected by repository, nothing at the gateway is left to stop,
          // and a later reconnect must not bring the repository back.
          const gone =
            result.status === "ok" ||
            (result.status === "error" && result.error.startsWith("github_app_not_connected:"));
          if (gone) {
            // Keep the newest watch's key first: when this is the newest watch,
            // its key would otherwise leave with it.
            await currentSecret();
            await edit(without(repo));
          }
          return result;
        });
      }
      if (dryRun) return call({ kind: "check", repo });
      return inTurn(async () => {
        const depositUrl = await options.depositUrl();
        if (!depositUrl)
          return {
            status: "error",
            error:
              "github_app_unavailable: This Rome has no relay mailbox, so GitHub's events have nowhere to arrive. Connect this Rome to Rome Cloud or fix Relay health in Settings, then follow again.",
          };
        const depositSecret = await currentSecret();
        if (!depositSecret)
          return {
            status: "error",
            error:
              "github_app_unavailable: This Rome has no GitHub webhook key yet. Follow the repository through the connector.",
          };
        const result = await call({ kind: "watch", repo, depositUrl, depositSecret });
        if (result.status === "ok") {
          const canonical = (result.data as { repo?: unknown } | undefined)?.repo;
          const watch = {
            repo: typeof canonical === "string" ? canonical : repo,
            depositUrl,
            depositSecret,
          };
          // The gateway keeps one URL and secret for this Rome, not one per
          // repository, so every kept watch takes the newest.
          await edit((watches) => [
            ...without(watch.repo)(watches).map((w) => ({ ...w, depositUrl, depositSecret })),
            watch,
          ]);
        }
        return result;
      });
    },
  });

  return {
    async renew() {
      for (const listed of await options.watches.get()) {
        await inTurn(async () => {
          // Only while still kept: a stop may have ended it since the list was read.
          const watch = (await options.watches.get()).find((w) => sameRepo(w.repo, listed.repo));
          if (!watch) return;
          // The URL and key this Rome keeps, over ones an older build wrote on
          // the watch. With no mailbox the watch waits for the next renewal: a
          // URL the watch carries may be an older mailbox, and the gateway keeps
          // one URL for every repository of this Rome.
          const depositUrl = await options.depositUrl();
          if (!depositUrl) return;
          const result = await call({
            kind: "watch",
            repo: watch.repo,
            depositUrl,
            depositSecret: (await currentSecret()) ?? watch.depositSecret,
          });
          if (result.status === "error" && !result.error.startsWith("github_app_not_connected:"))
            log.warn("github app watch not renewed", { repo: watch.repo, error: result.error });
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

/**
 * The same action in an action worker: the connector's actions run there, and
 * only main holds the GitHub connection and the kept watches, so each call is
 * handed to main (app-host/github-app-calls.ts).
 */
export function registerGithubAppActionProxy(
  actions: Pick<ActionRegistry, "register">,
  forward: (args: Record<string, unknown>) => Promise<ActionResult>,
): void {
  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchInputSchema),
    execute: (args) => forward(args as Record<string, unknown>),
  });
}
