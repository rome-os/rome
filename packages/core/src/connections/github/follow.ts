// How a GitHub connection has its events posted to Rome: a repository's through Rome's
// GitHub App when it is connected by repository, and otherwise through a webhook that Rome
// keeps on the repository or organization. Contract: docs/architecture/github-watch.md.

import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { createLogger } from "../../logger.js";
import type { CredentialRejected } from "../errors.js";
import { GATEWAY_HEADER, type GithubGateway } from "../github-app/gateway.js";
import type { NotSent } from "../http-call.js";
import { headerOf } from "../mailbox.js";
import type { PostingService, ReadWebhookRequest } from "../posted-events.js";
import { type EventSource, NoAnswer, type Progress } from "../service-adapter.js";
import {
  EVERY_EVENT,
  type GithubTarget,
  keyOf,
  nameOf,
  readDelivery,
  targetOf,
  targetOfKey,
} from "./events.js";
import {
  type AskGithub,
  GithubRefused,
  keepHook,
  type KnownHook,
  hooksOf,
  removeHook,
  removeMadeHooks,
  unionEvents,
} from "./webhooks.js";

/** How often each target is compared with GitHub: four times within the day the gateway
 *  keeps a follow. */
const CHECK_EVERY_MS = 6 * 60 * 60_000;
/** Targets that are due within this of each other are compared in one round. */
const TOGETHER_MS = 60_000;
/** How long until it asks again about a target GitHub did not answer about. */
const AGAIN_MS = 60_000;
const AT_ONCE = 4;

const log = createLogger("github-events");

/** What GitHub was told of one repository or organization. */
interface Followed {
  /** What Rome wants of it. */
  events: string[];
  /** False when an answer was lost, so GitHub may have more or less than this. */
  sure: boolean;
  checkedAt: number;
  /** Absent for one that is followed through the GitHub App. */
  hook?: KnownHook;
}

export interface GithubKept {
  /** Signs every delivery, whichever way it comes. */
  secret: string;
  /** Where the deliveries go. */
  url: string;
  /** By `keyOf`. */
  targets: Record<string, Followed>;
}

/** How one target came out of a round. */
interface Settled {
  followed?: Followed;
  refused: Progress["refused"];
  /** It has to be asked about again soon. */
  unanswered?: boolean;
}

const covers = (events: readonly string[], event: string) =>
  events.includes(event) || events.includes(EVERY_EVENT);

const why = (error: GithubRefused | NoAnswer | NotSent) =>
  error._tag === "GithubRefused"
    ? error.message
    : error._tag === "NotSent"
      ? error.message
      : "no answer came";

/** Reads a delivery, whichever way it comes. */
export const readGithubRequest: ReadWebhookRequest<GithubKept> = (request, { data, syncBy }) => {
  const event = readDelivery(request, data.secret);
  if (!event) return null;
  if (event === "ping") return { data, syncBy, events: [] };
  // The app sends every event of a repository. One that was renamed is not found here,
  // and the gateway goes on with it, so its events pass.
  if (headerOf(request.headers, GATEWAY_HEADER) !== undefined) {
    const { repository } = event.data as { repository?: { full_name?: unknown } };
    const followed = data.targets[keyOf({ repo: String(repository?.full_name) })];
    if (followed && !covers(followed.events, event.name)) return { data, syncBy, events: [] };
  }
  return { data, syncBy, events: [event] };
};

export function followGithub(
  ask: AskGithub<CredentialRejected | NoAnswer | NotSent>,
  /** The ids of the connections to GitHub, the one connected first leading. */
  connected: () => readonly string[],
  /** Present when GitHub is connected by repository. */
  gateway?: GithubGateway,
): PostingService<GithubKept> {
  const gatewayFor = (target: GithubTarget) =>
    gateway && "repo" in target ? { gateway, repo: target.repo } : null;

  /** Has nothing of the target posted any more. */
  const end = (key: string, before: Followed, url: string) => {
    const target = targetOfKey(key);
    const app = gatewayFor(target);
    const ended = app
      ? app.gateway.stop(app.repo)
      : before.hook && before.sure
        ? removeHook(ask, target, before.hook.id)
        : before.hook
          ? Effect.andThen(
              removeHook(ask, target, before.hook.id),
              removeMadeHooks(ask, target, url, connected),
            )
          : removeMadeHooks(ask, target, url, connected);
    const unanswered: Settled = {
      followed: { ...before, sure: false },
      refused: [],
      unanswered: true,
    };
    return ended.pipe(
      Effect.map((): Settled => {
        // Nobody recorded who wanted these, so the log is the only place that names them.
        if (before.hook && before.hook.earlier.length > 0)
          log.warn("a webhook ended with events that an older Rome asked for", {
            target: key,
            events: before.hook.earlier,
          });
        return { refused: [] };
      }),
      Effect.catchTags({
        // Refused for good, the account has no access left to end it with.
        GithubRefused: ({ passing }) =>
          Effect.succeed<Settled>(passing ? unanswered : { refused: [] }),
        NoAnswer: () => Effect.succeed(unanswered),
        NotSent: () => Effect.succeed(unanswered),
      }),
    );
  };

  /** Has what `sources` name of one target posted, and nothing else but what a webhook from
   *  before delivered. */
  const keep = (
    sources: readonly EventSource[],
    before: Followed | undefined,
    { secret, url }: GithubKept,
    moved: boolean,
  ): Effect.Effect<Settled, CredentialRejected> =>
    Effect.suspend(() => {
      const now = Date.now();
      const target = targetOf(sources[0]);
      const events = unionEvents(sources.map(({ event }) => event));
      const stands = before?.sure === true && !moved;
      const same = stands && before.events.join() === events.join();
      if (same && now - before.checkedAt < CHECK_EVERY_MS - TOGETHER_MS)
        return Effect.succeed({ followed: before, refused: [] });

      const app = gatewayFor(target);
      // Until then GitHub has what it had, so there is nothing new to end.
      let mayHaveWritten = false;
      const asked: Effect.Effect<Settled, CredentialRejected | GithubRefused | NoAnswer | NotSent> =
        Effect.gen(function* () {
          if (app) {
            mayHaveWritten = true;
            yield* app.gateway.follow(app.repo, url, secret);
            return { followed: { events, sure: true, checkedAt: now }, refused: [] };
          }
          const hooks = yield* hooksOf(ask, target);
          mayHaveWritten = true;
          const { hook, others } = yield* keepHook(ask, target, hooks, {
            events,
            asked: before?.events ?? [],
            url,
            secret,
            known: before?.hook,
            rewrite: !stands,
            connected: connected(),
          });
          // Each goes only now that the one that stays delivers, so no event is ever missing.
          let left = false;
          for (const id of others)
            yield* removeHook(ask, target, id).pipe(
              Effect.catchTags({
                GithubRefused: ({ passing }) => Effect.sync(() => void (left ||= passing)),
                NoAnswer: () => Effect.sync(() => void (left = true)),
                NotSent: () => Effect.sync(() => void (left = true)),
              }),
            );
          return {
            followed: { events, sure: !left, checkedAt: now, hook },
            refused: [],
            unanswered: left,
          };
        });

      const added = sources.filter(({ event }) => !stands || !covers(before.events, event));
      const refuse = (message: string) => added.map((source) => ({ source, message }));
      const unanswered = (error: GithubRefused | NoAnswer | NotSent): Settled => ({
        ...(mayHaveWritten && !same
          ? {
              followed: {
                events,
                sure: false,
                checkedAt: 0,
                ...(before?.hook ? { hook: before.hook } : {}),
              },
            }
          : before
            ? { followed: { ...before, sure: stands } }
            : {}),
        refused: refuse(
          `${nameOf(target)} cannot be followed now: ${why(error)}. Try again in a minute.`,
        ),
        unanswered: true,
      });
      return asked.pipe(
        Effect.catchTags({
          NoAnswer: (error) => Effect.succeed(unanswered(error)),
          NotSent: (error) => Effect.succeed(unanswered(error)),
          GithubRefused: (error): Effect.Effect<Settled, CredentialRejected> => {
            if (error.passing) return Effect.succeed(unanswered(error));
            const message =
              app || ![403, 404].includes(error.status)
                ? error.message
                : `a webhook on ${nameOf(target)} needs admin access, or it does not exist (HTTP ${error.status}: ${error.message})`;
            // Without access to the target's webhooks, or through the app to the repository,
            // none of its events is accepted any more.
            const lostAccess = app || !mayHaveWritten;
            const others = lostAccess ? [] : sources.filter((source) => !added.includes(source));
            // What was there before goes on without the new.
            if (added.length > 0 && others.length > 0)
              return Effect.map(
                keep(others, before, { secret, url, targets: {} }, moved),
                (settled) => ({
                  ...settled,
                  refused: [...refuse(message), ...settled.refused],
                }),
              );
            return Effect.succeed({
              // Not sure, so that who subscribes again has GitHub asked again.
              ...(before ? { followed: { ...before, sure: false, checkedAt: now } } : {}),
              refused: sources.map((source) => ({ source, message })),
            });
          },
        }),
      );
    });

  return {
    read: readGithubRequest,

    sync: ({ wanted, url, known }) =>
      Effect.gen(function* () {
        const before = known?.data;
        const kept: GithubKept = {
          secret: before?.secret ?? randomBytes(32).toString("hex"),
          url,
          targets: {},
        };
        const moved = before !== undefined && before.url !== url;
        const sources = new Map<string, EventSource[]>();
        for (const source of wanted) {
          const key = keyOf(targetOf(source));
          sources.set(key, [...(sources.get(key) ?? []), source]);
        }
        const settled = yield* Effect.forEach(
          new Set([...Object.keys(before?.targets ?? {}), ...sources.keys()]),
          (key) => {
            const followed = before?.targets[key];
            const mine = sources.get(key);
            return Effect.map(
              mine ? keep(mine, followed, kept, moved) : end(key, followed as Followed, url),
              (each) => ({ key, ...each }),
            );
          },
          { concurrency: AT_ONCE },
        );
        for (const { key, followed } of settled) if (followed) kept.targets[key] = followed;
        const unanswered = settled.some((each) => each.unanswered);
        if (unanswered)
          log.warn("GitHub was not reached about some targets", {
            targets: settled.flatMap((each) => (each.unanswered ? each.key : [])),
          });
        // Told that everything has ended, Rome would forget what is left.
        if (wanted.length === 0 && unanswered) return yield* new NoAnswer({});
        const checked = Object.values(kept.targets).map(({ checkedAt }) => checkedAt);
        return {
          events: [],
          refused: settled.flatMap(({ refused }) => refused),
          data: kept,
          syncBy: unanswered
            ? Date.now() + AGAIN_MS
            : Math.min(Date.now(), ...checked) + CHECK_EVERY_MS,
        };
      }),
  };
}
