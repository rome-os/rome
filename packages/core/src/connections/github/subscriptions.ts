// Who in Rome asks for GitHub's events: the actions of watch-actions.ts, and a wait on an
// event (`defer`, and a search of the event catalog that names a target). Each keeps its
// subscriptions apart by their ids. Contract: docs/architecture/github-watch.md.

import type { EventFilterCondition } from "@rome-os/app-runtime";
import { Data, Effect, Result } from "effect";
import type { ActionResult } from "../../apps/actions/types.js";
import { createLogger } from "../../logger.js";
import { actionResultOf } from "../connection-actions.js";
import { type Connections, NotRun } from "../connection-layer/connections.js";
import type { Subscription } from "../connection-layer/following.js";
import type { HttpResponse } from "../http-call.js";
import type { NoAnswer } from "../service-adapter.js";
import { EVERY_EVENT, type GithubTarget, keyOf, nameOf, targetOf } from "./events.js";
import {
  type AskGithub,
  canonicalName,
  type GithubRefused,
  isFormerUrl,
  removeHooks,
} from "./webhooks.js";

const log = createLogger("github-events");

const SERVICE = "github";
const TOPIC_PREFIX = "provider:event:github.";
/** Routines can match an event's publisher, so it is part of the topic's contract. */
const PUBLISHER = "connector";

const REPO_FIELD = "repository.full_name";
const ORG_FIELD = "organization.login";

export interface GithubSubscriptionsDeps {
  connections: Pick<
    Connections,
    "accountFor" | "callTool" | "events" | "list" | "subscribe" | "unsubscribe"
  >;
  /** Every subscription to GitHub, whoever made it. */
  subscriptions(): readonly Subscription[];
  /** The relay mailbox's URL, or null while there is none. */
  mailboxUrl(): Promise<string | null>;
}

type WaitAnswer = { ok: true; subscription: string } | { ok: false; error: string };

export type GithubSubscriptions = ReturnType<typeof githubSubscriptions>;

/** GitHub was not asked, or no answer came. */
class NotReached extends Data.TaggedError("NotReached")<{ readonly message: string }> {}

const failure = (error: string): ActionResult => ({ status: "error", error });

const wordsOf = (error: NotRun | NoAnswer) =>
  error instanceof NotRun
    ? error.message
    : "GitHub did not answer. The outcome is unknown: check before retrying.";

/** The ids of what `github_subscribe` made for `target` start with this. */
const actionIds = (target: GithubTarget) => `github_subscribe:${keyOf(target)}:`;

/** The id `github_subscribe` gives a subscription. The same one asked for twice is one. */
export const actionSubscriptionId = (target: GithubTarget, event: string) =>
  actionIds(target) + event;

/** The target a wait's filter names. A repository is the narrower one, so it wins when both
 *  are given. */
function targetIn(filter: readonly EventFilterCondition[]): GithubTarget | null {
  const value = (field: string) => filter.find((each) => each.field === field)?.equals.trim();
  const repo = value(REPO_FIELD);
  if (repo && /^[^/\s]+\/[^/\s]+$/.test(repo)) return { repo };
  const org = value(ORG_FIELD);
  return org ? { org } : null;
}

export function githubSubscriptions({
  connections,
  subscriptions,
  mailboxUrl,
}: GithubSubscriptionsDeps) {
  const ask: AskGithub<NotReached> = (call) =>
    connections.callTool({ service: SERVICE, tool: "call", args: { ...call } }).pipe(
      Effect.mapError((error) => new NotReached({ message: wordsOf(error) })),
      Effect.flatMap((answer) => {
        const result = actionResultOf(answer);
        return result.status === "ok"
          ? Effect.succeed(result.data as HttpResponse)
          : Effect.fail(
              new NotReached({
                message: result.status === "error" ? result.error : "GitHub did not answer.",
              }),
            );
      }),
    );

  const subscribeTo = (id: string, target: GithubTarget, event: string) =>
    connections
      .subscribe(id, { service: SERVICE, event, args: { ...target } })
      .pipe(Effect.mapError(wordsOf));

  /** Whether someone subscribed to `event` of `target` for the account connected now. */
  const isSubscribed = (target: GithubTarget, event: string) => {
    const accounts = connections
      .list()
      .flatMap(({ service, account }) => (service === SERVICE ? account.toLowerCase() : []));
    return subscriptions().some(
      (each) =>
        accounts.includes(each.account.toLowerCase()) &&
        keyOf(targetOf(each)) === keyOf(target) &&
        [event, EVERY_EVENT].includes(each.event),
    );
  };

  /** What a wait would meet, without asking GitHub. */
  const check = (target: GithubTarget, event: string): Effect.Effect<WaitAnswer> =>
    connections.accountFor({ service: SERVICE, tool: "call" }).pipe(
      Effect.map((): WaitAnswer => {
        const { state } = connections.list().find(({ service }) => service === SERVICE) ?? {};
        return state === "needs_reconnect"
          ? {
              ok: false,
              error:
                "github_connection_broken: GitHub needs reconnecting. Ask the guardian to reconnect it in Settings → Connections.",
            }
          : { ok: true, subscription: isSubscribed(target, event) ? "active" : "inactive" };
      }),
      Effect.catch(({ message }) => Effect.succeed<WaitAnswer>({ ok: false, error: message })),
    );

  const wait = (target: GithubTarget, event: string): Effect.Effect<WaitAnswer, string> =>
    Effect.gen(function* () {
      const name = nameOf(target);
      const canonical = yield* canonicalName(ask, target).pipe(
        Effect.catch((error: NotReached | GithubRefused) => {
          if (error._tag === "NotReached") return Effect.fail(error.message);
          // It cannot be read, and the subscribe says why, such as Rome's GitHub App missing.
          if ([403, 404].includes(error.status) && !error.passing) return Effect.succeed(name);
          return Effect.fail(`GitHub could not be asked about ${name}: ${error.message}`);
        }),
      );
      // GitHub takes a name in any case, but a filter compares exactly.
      if (canonical !== name)
        return yield* Effect.fail(
          `GitHub spells ${name} as ${canonical}. Filter ${"repo" in target ? REPO_FIELD : ORG_FIELD} on "${canonical}"; events carry that exact value.`,
        );
      const subscription = isSubscribed(target, event) ? "existing" : "created";
      yield* subscribeTo(`wait:${keyOf(target)}:${event}`, target, event);
      return { ok: true, subscription };
    });

  return {
    /** Has the target's `events` reach Rome's event bus. The first refused ends the call. What
     *  was subscribed to until then stays: ending it could end a webhook with events that an
     *  older Rome asked for. */
    async subscribe(target: GithubTarget, events: readonly string[]): Promise<ActionResult> {
      const names = [...new Set(events.map((event) => event.toLowerCase()))];
      for (const [index, event] of names.entries()) {
        const done = await Effect.runPromise(
          Effect.result(subscribeTo(actionSubscriptionId(target, event), target, event)),
        );
        if (Result.isSuccess(done)) continue;
        const made = names.slice(0, index).join(", ");
        return failure(
          made
            ? `${event}: ${done.failure} Subscribed to until then: ${made}. Not tried: ${names.slice(index + 1).join(", ") || "none"}.`
            : done.failure,
        );
      }
      const every = names.includes(EVERY_EVENT);
      return {
        status: "ok",
        data: {
          target: nameOf(target),
          events: names,
          topics: every ? null : names.map((event) => TOPIC_PREFIX + event),
          note: every
            ? "Events fire as `provider:event:github.<event>` — bind a routine to the specific event you need."
            : "Bind a routine's event-bus trigger to one of `topics`.",
        },
      };
    },

    /** Ends what `subscribe` made for the target, and deletes the webhooks an older Rome made
     *  there, which are nobody's. Ending what is not subscribed is a success. */
    async unsubscribe(target: GithubTarget): Promise<ActionResult> {
      const mine = subscriptions().filter(({ id }) => id.startsWith(actionIds(target)));
      for (const { id } of mine) await Effect.runPromise(connections.unsubscribe(id));

      const mailbox = await mailboxUrl();
      const former = await Effect.runPromise(
        Effect.result(
          mailbox
            ? removeHooks(ask, target, (url) => isFormerUrl(url, mailbox))
            : Effect.succeed(0),
        ),
      );
      if (Result.isFailure(former) && mine.length === 0) {
        const { failure: error } = former;
        // Without access to the target's webhooks, the account has none there to end.
        if (error._tag === "NotReached" || error.passing)
          return failure(`GitHub could not be asked about older webhooks: ${error.message}`);
      }
      const deleted = mine.length + (Result.isSuccess(former) ? former.success : 0);
      return {
        status: "ok",
        data: {
          target: nameOf(target),
          deleted,
          note:
            deleted > 0
              ? "These events no longer reach Rome for this subscription. Other parts of Rome that wait on the same target keep theirs."
              : "Nothing was subscribed, so there was nothing to remove.",
        },
      };
    },

    /** GitHub's events as `defer` and the event catalog know them. */
    source() {
      return {
        appId: PUBLISHER,
        events: `${TOPIC_PREFIX}*`,
        types: connections
          .events()
          .flatMap(({ service, name }) =>
            service === SERVICE && name !== EVERY_EVENT ? name : [],
          ),
        keys: [[REPO_FIELD], [ORG_FIELD]],
        /** Checks, or makes, what a wait on one event needs, for the target its filter names. */
        ensure: async ({
          eventName,
          filter,
          dryRun,
        }: {
          eventName: string;
          filter: readonly EventFilterCondition[];
          dryRun: boolean;
        }): Promise<WaitAnswer> => {
          const event = eventName.slice(TOPIC_PREFIX.length);
          const target = targetIn(filter);
          if (!event || !target)
            return {
              ok: false,
              error: `${eventName} needs a filter on ${REPO_FIELD} (owner/name) or ${ORG_FIELD}`,
            };
          if (dryRun) return Effect.runPromise(check(target, event));
          const done = await Effect.runPromise(Effect.result(wait(target, event)));
          if (Result.isSuccess(done)) return done.success;
          log.error("a wait on a GitHub event could not subscribe", {
            target: nameOf(target),
            event,
            error: done.failure,
          });
          return { ok: false, error: done.failure };
        },
      };
    },
  };
}
