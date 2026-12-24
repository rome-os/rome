// Events of a repository through Rome's GitHub App. The app's webhook reaches the GitHub
// gateway on Rome Cloud, which passes a repository's events to the instances following it.
// Following needs no repository webhook, so no admin access: the person's token only has
// to reach the repository through an installation of the app. The gateway keeps one URL and
// one secret for each Rome, and a follow for a day. Contract: rome-cloud
// docs/github-gateway.md.

import { Effect, Semaphore } from "effect";
import { cloudBearer } from "../../instance/instance-identity.js";
import { CredentialRejected } from "../errors.js";
import { GithubRefused } from "../github/webhooks.js";
import { exchange, type HttpCall, type NotSent } from "../http-call.js";
import type { CloudEndpoint } from "../posted-events.js";
import type { NoAnswer } from "../service-adapter.js";

/** Under the 30 seconds a subscribe waits. The gateway reads GitHub twice. */
const REQUEST_TIMEOUT_MS = 20_000;

/** Set on what the gateway posts to Rome. */
export const GATEWAY_HEADER = "x-rome-github-app";

type Asked<A = void> = Effect.Effect<A, CredentialRejected | GithubRefused | NoAnswer | NotSent>;

export interface GithubGateway {
  /** Has the repository's events posted for a day, and answers GitHub's id of it, which a
   *  rename keeps. */
  follow(repo: string, to: CloudEndpoint): Asked<number | undefined>;
  /** Ending what is not followed is a success. */
  stop(repo: string): Asked;
}

/**
 * The gateway keeps one follow of a repository for this Rome, however many of its connections
 * want it. Returns what gives each connection a gateway of its own, whose `stop` leaves the
 * follow while the repository `isWantedBeside` this one. It asks one thing at a time about a
 * repository, so that no stop overtakes the follow of another connection.
 */
export function sharedFollows() {
  const turns = new Map<string, Semaphore.Semaphore>();
  const turnOf = (repo: string) => {
    const key = repo.toLowerCase();
    const turn = turns.get(key) ?? Semaphore.makeUnsafe(1);
    turns.set(key, turn);
    return turn.withPermits(1);
  };
  return (gateway: GithubGateway, isWantedBeside: (repo: string) => boolean): GithubGateway => ({
    follow: (repo, to) => turnOf(repo)(gateway.follow(repo, to)),
    stop: (repo) =>
      turnOf(repo)(Effect.suspend(() => (isWantedBeside(repo) ? Effect.void : gateway.stop(repo)))),
  });
}

export function githubGateway(gatewayUrl: string, userToken: string): GithubGateway {
  const ask = (repo: string, call: Pick<HttpCall, "method" | "body">): Asked<unknown> =>
    Effect.gen(function* () {
      const bearer = yield* Effect.promise(cloudBearer);
      if (!bearer)
        return yield* new GithubRefused({
          status: 0,
          message: "github_app_unavailable: This Rome is not linked to Rome Cloud",
          passing: true,
        });
      const { status, data } = yield* exchange(
        new URL("/v1/watch", gatewayUrl),
        { path: "/v1/watch", ...call },
        {
          defaults: { Authorization: `Bearer ${bearer}`, "Cache-Control": "no-store" },
          timeoutMs: REQUEST_TIMEOUT_MS,
        },
      );
      if (status < 400) return data;
      const { error, installUrl } = (data ?? {}) as { error?: unknown; installUrl?: unknown };
      if (error === "bad_user_token")
        return yield* Effect.fail(new CredentialRejected({ cause: new Error("bad_user_token") }));
      if (error === "not_installed")
        return yield* new GithubRefused({
          status,
          message: `github_app_not_installed: Rome's GitHub App is not installed on ${repo}, or this GitHub account can't read it. Ask the guardian to install the app on the repository's owner and pick ${repo}${typeof installUrl === "string" ? ` at ${installUrl}` : ""}, then subscribe again.`,
          passing: false,
        });
      return yield* new GithubRefused({
        status,
        message:
          error === "invalid_token"
            ? "github_app_unavailable: Rome Cloud did not accept this Rome. Link it again in Settings"
            : `github_app_unavailable: Rome's GitHub service answered ${status}${typeof error === "string" ? ` (${error})` : ""}`,
        passing: true,
      });
    });
  return {
    follow: (repo, { url: depositUrl, secret: depositSecret }) =>
      Effect.map(
        ask(repo, { method: "POST", body: { repo, depositUrl, depositSecret, userToken } }),
        (data) => {
          const { repositoryId } = (data ?? {}) as { repositoryId?: unknown };
          return typeof repositoryId === "number" ? repositoryId : undefined;
        },
      ),
    stop: (repo) => Effect.asVoid(ask(repo, { method: "DELETE", body: { repo } })),
  };
}
