// Watching GitHub: its events reach Rome through a webhook on a repository or
// an organization, or, when GitHub is connected by repository, through Rome's
// GitHub App (../github-app/watch.ts). Both sign with one secret, and post here.
// Contract: docs/architecture/github-watch.md.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { EventFilterCondition } from "@rome-os/app-runtime";
import { Effect } from "effect";
import type { ActionResult } from "../../apps/actions/types.js";
import { createLogger } from "../../logger.js";
import { actionResultOf } from "../connection-actions.js";
import { type Connections, NotRun } from "../connection-layer/connections.js";
import { type GithubAppWatches, notByRepository } from "../github-app/watch.js";
import { headerOf, type MailboxAnswer, type MailboxDelivery } from "../mailbox.js";
import {
  type CallGithub,
  canonicalName,
  delivers,
  type GithubHookUrls,
  GithubNotReached,
  GithubRefused,
  type GithubTarget,
  subscribeHook,
  unsubscribeHooks,
} from "./webhooks.js";

const log = createLogger("github-watch");

const TOPIC_PREFIX = "provider:event:github.";
/** The Connector's id. Routines can match an event's publisher, so it is part of the topic's contract. */
export const GITHUB_PUBLISHER = "connector";

const REPO_FIELD = "repository.full_name";
const ORG_FIELD = "organization.login";

/** What `defer` can wait on, and the event catalog lists. */
export const GITHUB_EVENTS = {
  events: `${TOPIC_PREFIX}*`,
  types: [
    "push",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "issues",
    "issue_comment",
    "workflow_run",
    "workflow_job",
    "check_suite",
    "check_run",
    "status",
    "release",
    "create",
    "delete",
    "deployment_status",
  ],
  keys: [[REPO_FIELD], [ORG_FIELD]],
};

/** The header each of GitHub's deliveries names its event in. */
export const GITHUB_EVENT_HEADER = "x-github-event";

const NO_RELAY =
  "This instance has no relay mailbox configured. Connect the instance to Rome Cloud or fix Relay health in Settings before subscribing to GitHub events.";

export interface OwedGithubEvent {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}

export interface GithubEventStore {
  secret(): string | undefined;
  ensureSecret(): string;
  owed(now: Date): OwedGithubEvent[];
}

export interface GithubWatchDeps {
  store: GithubEventStore;
  app: GithubAppWatches;
  connections: Pick<Connections, "callTool">;
  /** Where Rome's webhooks post. No `url` while this Rome has no relay mailbox. */
  hookUrls(): Promise<Omit<GithubHookUrls, "url"> & { url: string | null }>;
  /** Where the GitHub App's gateway posts, or null as above. */
  appUrl(): Promise<string | null>;
  /** Keeps the relay mailbox drained. */
  claimMailbox(): () => void;
  publish(event: {
    name: string;
    source: string;
    id: string;
    payload: Record<string, unknown>;
  }): void;
}

export type WaitAnswer = { ok: true; subscription: string } | { ok: false; error: string };

export type GithubWatch = ReturnType<typeof createGithubWatch>;

const failure = (error: string): ActionResult => ({ status: "error", error });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const nameOf = (target: GithubTarget) => ("repo" in target ? target.repo : target.org);

/** The error of a call that found no working connection, whose words say what to do. */
const connectionError = (error: unknown): string | null =>
  error instanceof GithubNotReached && /^github_(not_connected|connection_)/.test(error.message)
    ? error.message
    : null;

function signedWith(secret: string, body: Uint8Array, signature: string | undefined): boolean {
  const given = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "")?.[1];
  if (!given) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(given, "hex"));
}

/** The repository or organization a wait's filter names. A repository is the
 *  narrower target, so it wins when both are given. */
function targetOf(filter: readonly EventFilterCondition[]): GithubTarget | null {
  const value = (field: string) => filter.find((c) => c.field === field)?.equals.trim();
  const repo = value(REPO_FIELD);
  if (repo && /^[^/\s]+\/[^/\s]+$/.test(repo)) return { repo };
  const org = value(ORG_FIELD);
  return org ? { org } : null;
}

/** The topics of the events, and what to do with them. Null for all events, which have no fixed list. */
function topicsOf(events: readonly string[]) {
  const topics = events.includes("*")
    ? null
    : events.map((event) => TOPIC_PREFIX + event.toLowerCase());
  return {
    topics,
    note: topics
      ? "Bind a routine's event-bus trigger to one of `topics`."
      : "Events fire as `provider:event:github.<event>` — bind a routine to the specific event you need.",
  };
}

/** Create it at boot: what it publishes reaches routines in the async context it is created in. */
export function createGithubWatch(deps: GithubWatchDeps) {
  const { store, app, connections } = deps;
  const callGithub: CallGithub = (args) =>
    Effect.runPromise(
      connections.callTool({ service: "github", tool: "call", args: { ...args } }).pipe(
        Effect.match({
          onSuccess: actionResultOf,
          onFailure: (error) =>
            failure(
              error instanceof NotRun
                ? error.message
                : "GitHub did not answer. The outcome is unknown: check before retrying.",
            ),
        }),
      ),
    );
  const outside = AsyncLocalStorage.snapshot();

  let started = false;
  let claimed = false;
  /** Holds the relay mailbox once something may post to it. */
  const claim = () => {
    if (!started || claimed || !store.secret()) return;
    claimed = true;
    deps.claimMailbox();
  };
  const secret = () => {
    const kept = store.ensureSecret();
    claim();
    return kept;
  };

  // A change reads a target's webhook, merges events and writes it back, so two
  // at once would drop each other's.
  const queues = new Map<string, Promise<unknown>>();
  const inTurn = <T>(target: GithubTarget, task: () => Promise<T>): Promise<T> => {
    const key = JSON.stringify(target).toLowerCase();
    const next = (queues.get(key) ?? Promise.resolve()).then(task);
    const tail = next
      .catch(() => undefined)
      .then(() => void (queues.get(key) === tail && queues.delete(key)));
    queues.set(key, tail);
    return next;
  };

  const publish = (id: string, name: string, payload: Record<string, unknown>) =>
    outside(() => deps.publish({ name, source: GITHUB_PUBLISHER, id, payload }));

  /** Follows a repository through the GitHub App. Null when GitHub is not connected by repository. */
  const followThroughApp = async (repo: string): Promise<ActionResult | null> => {
    const depositUrl = await deps.appUrl();
    const result = await (depositUrl ? app.follow(repo, depositUrl) : app.check(repo));
    // The first follow makes the secret.
    claim();
    if (notByRepository(result)) return null;
    return depositUrl ? result : failure(NO_RELAY);
  };

  return {
    /** Call it once routines listen: an event published before that would reach none of them. */
    start(): void {
      started = true;
      claim();
      try {
        for (const { id, topic, payload } of store.owed(new Date())) publish(id, topic, payload);
      } catch (error) {
        log.error("events the Connector owed not all published", { error: messageOf(error) });
      }
    },
    stop(): void {
      started = false;
    },

    /** Takes one delivery, whichever of Rome's URLs GitHub or the gateway posted it to. */
    async receive({ headers, body }: MailboxDelivery): Promise<MailboxAnswer> {
      if (!started) return "not_yet";
      const kept = store.secret();
      const bytes = body ?? new Uint8Array(0);
      if (!kept || !signedWith(kept, bytes, headerOf(headers, "x-hub-signature-256"))) {
        log.warn("github delivery rejected", { reason: kept ? "bad signature" : "no secret" });
        return "rejected";
      }
      const event = headerOf(headers, GITHUB_EVENT_HEADER);
      // GitHub's test of a new webhook.
      if (event === "ping") return "taken";
      const id = headerOf(headers, "x-github-delivery");
      if (!event || !id) return "rejected";
      let payload: unknown;
      try {
        payload = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        payload = null;
      }
      const isObject = typeof payload === "object" && payload !== null && !Array.isArray(payload);
      publish(
        id,
        TOPIC_PREFIX + event.toLowerCase(),
        isObject ? (payload as Record<string, unknown>) : {},
      );
      return "taken";
    },

    /** Has the target's `events` reach Rome's event bus, besides those that do already. */
    async subscribe(target: GithubTarget, events: string[]): Promise<ActionResult> {
      if ("repo" in target) {
        const viaApp = await followThroughApp(target.repo);
        // The app sends every event of the repository.
        if (viaApp?.status === "ok")
          return {
            status: "ok",
            data: { target: target.repo, via: "github_app", events, ...topicsOf(events) },
          };
        if (viaApp) return viaApp;
      }
      const { url, ...earlier } = await deps.hookUrls();
      if (!url) return failure(NO_RELAY);
      try {
        const done = await inTurn(target, () =>
          subscribeHook(callGithub, target, { url, ...earlier }, events, secret()),
        );
        return {
          status: "ok",
          data: { target: nameOf(target), ...done, ...topicsOf(done.events) },
        };
      } catch (error) {
        log.error("github webhook subscribe failed", {
          target: nameOf(target),
          error: messageOf(error),
        });
        return failure(
          connectionError(error) ?? `GitHub webhook subscribe failed: ${messageOf(error)}`,
        );
      }
    },

    /** Checks, or makes, what a wait on one event needs, for the target its filter names. */
    async ensure({
      eventName,
      filter,
      dryRun,
    }: {
      eventName: string;
      filter: readonly EventFilterCondition[];
      dryRun: boolean;
    }): Promise<WaitAnswer> {
      const event = eventName.slice(TOPIC_PREFIX.length);
      const target = targetOf(filter);
      if (!event || !target)
        return {
          ok: false,
          error: `${eventName} needs a filter on ${REPO_FIELD} (owner/name) or ${ORG_FIELD}`,
        };
      const name = nameOf(target);
      const failed = (error: string): WaitAnswer => {
        log.error("github event ensure failed", { target: name, event, error });
        return { ok: false, error };
      };
      // GitHub takes a name in any case, but a filter compares exactly.
      const misspelled = (canonical: unknown) =>
        typeof canonical === "string" && canonical !== name
          ? `GitHub spells ${name} as ${canonical}. Filter ${"repo" in target ? REPO_FIELD : ORG_FIELD} on "${canonical}"; events carry that exact value.`
          : null;

      if ("repo" in target) {
        const viaApp = dryRun ? await app.check(name) : await followThroughApp(name);
        if (viaApp && !notByRepository(viaApp)) {
          if (viaApp.status !== "ok")
            return failed(viaApp.status === "error" ? viaApp.error : viaApp.status);
          const wrong = misspelled((viaApp.data as { repo?: unknown }).repo);
          return wrong
            ? failed(wrong)
            : { ok: true, subscription: dryRun ? "inactive" : "created" };
        }
      }
      const { url, ...earlier } = await deps.hookUrls();
      if (!url) return failed(NO_RELAY);
      const urls = { url, ...earlier };
      try {
        return await inTurn(target, async (): Promise<WaitAnswer> => {
          const wrong = misspelled(await canonicalName(callGithub, target));
          if (wrong) return failed(wrong);
          const delivering = await delivers(callGithub, target, urls, event);
          if (dryRun) return { ok: true, subscription: delivering ? "active" : "inactive" };
          if (delivering) return { ok: true, subscription: "existing" };
          await subscribeHook(callGithub, target, urls, [event], secret());
          return { ok: true, subscription: "created" };
        });
      } catch (error) {
        const refused = error instanceof GithubRefused && [403, 404].includes(error.status);
        return failed(
          connectionError(error) ??
            (refused
              ? `GitHub refused the webhook on ${name}: admin access is required, or it does not exist (HTTP ${error.status})`
              : `GitHub webhook on ${name} failed: ${messageOf(error)}`),
        );
      }
    },

    /** Ends the target's events. Ending what is not subscribed is a success. */
    async unsubscribe(target: GithubTarget): Promise<ActionResult> {
      if ("repo" in target) {
        const stopped = await app.stop(target.repo);
        if (stopped.status === "ok") {
          const removed = (stopped.data as { removed?: unknown }).removed === true;
          return { status: "ok", data: { target: target.repo, via: "github_app", removed } };
        }
        if (!notByRepository(stopped)) return stopped;
      }
      const { url, former, direct } = await deps.hookUrls();
      const ours = [url, ...former, direct].filter((each) => each !== null);
      try {
        const deleted = await inTurn(target, () => unsubscribeHooks(callGithub, target, ours));
        return {
          status: "ok",
          data: {
            target: nameOf(target),
            deleted,
            note:
              deleted > 0
                ? `Removed ${deleted} Rome-registered GitHub webhook(s).`
                : "No Rome-registered GitHub webhook was found — nothing to remove.",
          },
        };
      } catch (error) {
        log.error("github webhook unsubscribe failed", {
          target: nameOf(target),
          error: messageOf(error),
        });
        return failure(
          connectionError(error) ?? `GitHub webhook unsubscribe failed: ${messageOf(error)}`,
        );
      }
    },
  };
}
