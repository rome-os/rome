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
/** Reserve the old settings key so the API cannot expose a pre-upgrade secret. */
export const GITHUB_APP_WATCHES_KEY = "githubAppWatches";

const log = createLogger("github-app-watch");

/** How long one call to the gateway may take; it reads GitHub twice. */
const REQUEST_TIMEOUT_MS = 30_000;

const watchSchema = z
  .object({
    repo: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repo must be 'owner/name'"),
    // Older Connector versions send these. Only Core chooses the destination and key.
    depositUrl: z.string().url().optional(),
    depositSecret: z.string().min(32).optional(),
    /** Only check that the repository can be followed; record nothing. */
    dryRun: z.boolean().optional(),
    /** Stop receiving the repository's events. */
    stop: z.boolean().optional(),
  })
  .strict();

const registrationSchema = z.object({
  repo: watchSchema.shape.repo,
  repositoryId: z.number().int().positive(),
});

/** A repository this Rome receives through the app, as last sent to the gateway. */
export interface GithubAppWatch {
  repo: string;
  /** A rename at GitHub must leave the original follow addressable for stop. */
  aliases?: string[];
  /** Legacy watches carried the mailbox and signing secret until their first renewal. */
  depositUrl?: string;
  depositSecret?: string;
}

/** Where the watches are kept, so they can be renewed: the gateway keeps one for a day. */
export interface GithubAppWatchStore {
  keys(): string[];
  resolve(repo: string): { key: string; repo: string } | undefined;
  get(repo: string): GithubAppWatch | undefined;
  put(watch: GithubAppWatch, key?: string, priorKey?: string): void;
  remove(repo: string): void;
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
  endpoint: () => Promise<string | null>;
  secret: () => string;
  claimMailbox: () => () => void;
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
    "Receive, or stop receiving, a GitHub repository's events through Rome's GitHub App, without a repository webhook. Only when GitHub is connected by repository; github_app_not_connected means it is not, and repository webhooks apply. github_app_not_installed means the app is not installed on that repository: ask the guardian to install it there. The connector calls this when it follows a repository; agents normally use the connector's follow instead.",
  complexity: "simple",
  speed: "moderate",
  reliability: "high",
  sideEffects: "write",
} as const;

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
): { renew: () => Promise<void>; admission: (id: number) => "accepted" | "not_yet" | "rejected" } {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const readToken = options.readToken ?? readGithubAccessTokenFile;
  const bearer = options.bearer ?? cloudBearer;

  let release = options.watches.keys().length ? options.claimMailbox() : undefined;
  type Call = { kind: "watch" | "check" | "stop"; repo: string; renewing?: string };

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
    let { repo } = input;
    // A name can be reassigned between renewals. Only legacy name-keyed
    // watches and explicit follows may bind to a repository by name.
    const pinned = input.renewing && /^\d+$/.test(input.renewing) ? input.renewing : undefined;
    if (pinned) {
      try {
        const response = await fetchImpl(new URL(`https://api.github.com/repositories/${pinned}`), {
          headers: { Authorization: `Bearer ${userToken}`, Accept: "application/vnd.github+json" },
          redirect: "error",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) return { status: "error", error: refusal(repo, response.status, null) };
        const current = z
          .object({ id: z.literal(Number(pinned)), full_name: watchSchema.shape.repo })
          .parse(await response.json());
        repo = current.full_name;
      } catch {
        return { status: "error", error: refusal(repo, 0, null) };
      }
    }
    const depositUrl = input.kind === "watch" ? await options.endpoint() : null;
    if (input.kind === "watch" && !depositUrl) {
      return {
        status: "error",
        error:
          "This instance has no relay mailbox configured. Connect the instance to Rome Cloud or fix Relay health in Settings before subscribing to GitHub events.",
      };
    }
    const depositSecret = depositUrl ? options.secret() : undefined;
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
                  depositUrl,
                  depositSecret,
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
    if (depositUrl && depositSecret) {
      const registration = registrationSchema.safeParse(body);
      if (!registration.success)
        return {
          status: "error",
          error: "github_app_unavailable: incomplete gateway registration",
        };
      const { repo: canonical, repositoryId } = registration.data;
      const key = String(repositoryId);
      if (pinned && pinned !== key) {
        return {
          status: "error",
          error: "github_app_unavailable: repository changed during renewal",
        };
      }
      const previous = options.watches.get(key);
      // A normal renewal already has the right key, name and aliases.
      if (input.renewing === key && previous?.repo === canonical)
        return { status: "ok", data: body ?? {} };
      const aliases = new Set(previous?.aliases);
      aliases.add(repo.toLowerCase());
      if (previous) aliases.add(previous.repo.toLowerCase());
      aliases.delete(canonical.toLowerCase());
      options.watches.put(
        { repo: canonical, ...(aliases.size ? { aliases: [...aliases] } : {}) },
        key,
        input.renewing ?? repo.toLowerCase(),
      );
      release ??= options.claimMailbox();
    }
    return { status: "ok", data: body ?? {} };
  }

  // Only one registration runs at a time. A delivery may beat its response.
  let registering = false;
  async function register(repo: string, renewing?: string) {
    registering = true;
    try {
      return await call({ kind: "watch", repo, renewing });
    } finally {
      registering = false;
    }
  }

  // Serialize gateway calls so a renewal cannot undo a concurrent stop.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task);
    queue = next.catch(() => undefined);
    return next;
  };

  actions.register({
    config: WATCH_CONFIG,
    inputSchema: z.toJSONSchema(watchSchema),
    async execute(args) {
      const parsed = watchSchema.safeParse(args);
      if (!parsed.success) return { status: "error", error: parsed.error.issues[0].message };
      const { repo, dryRun, stop } = parsed.data;
      if (stop) {
        return inTurn(async () => {
          const watch = options.watches.resolve(repo);
          const result = await call({ kind: "stop", repo: watch?.repo ?? repo });
          // Not connected by repository, nothing at the gateway is left to stop,
          // and a later reconnect must not bring the repository back.
          const gone =
            result.status === "ok" ||
            (result.status === "error" && result.error.startsWith("github_app_not_connected:"));
          if (gone) {
            options.watches.remove(watch?.key ?? repo);
            if (!options.watches.keys().length) {
              release?.();
              release = undefined;
            }
          }
          return result;
        });
      }
      if (dryRun) return call({ kind: "check", repo });
      return inTurn(() => register(repo));
    },
  });

  return {
    admission(id) {
      if (options.watches.get(String(id))) return "accepted";
      return registering ? "not_yet" : "rejected";
    },
    async renew() {
      for (const repo of options.watches.keys()) {
        await inTurn(async () => {
          // Only while still kept: a stop may have ended it since the list was read.
          const watch = options.watches.get(repo);
          if (!watch) return;
          const result = await register(watch.repo, repo);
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
    inputSchema: z.toJSONSchema(watchSchema),
    execute: (args) => forward(args as Record<string, unknown>),
  });
}
