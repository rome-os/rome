// How a GitHub connection has its events posted to Rome: a repository's through Rome's
// GitHub App when it is connected by repository, and otherwise through a webhook that Rome
// keeps on the repository or organization. Contract: docs/architecture/github-watch.md.

import { randomBytes } from "node:crypto";
import { Effect } from "effect";
import { createLogger } from "../../logger.js";
import type { CredentialRejected } from "../errors.js";
import { GATEWAY_HEADER, type GithubGateway } from "../github-app/gateway.js";
import type { NotSent } from "../http-call.js";
import { headerOf, type MailboxDelivery } from "../mailbox.js";
import type { CloudEndpoint, PostingService, ReadWebhookRequest } from "../posted-events.js";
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
/** How long until it asks again about what GitHub refused. Nobody tells Rome that the person
 *  has put it right there, and they may be waiting for it. */
const REFUSED_AGAIN_MS = 5 * 60_000;
const AT_ONCE = 4;

/** The header a webhook names itself in. */
const HOOK_ID_HEADER = "x-github-hook-id";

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
  /** GitHub's id of a repository followed through the GitHub App. Absent in what an older Rome
   *  kept, until the gateway is asked again. */
  repositoryId?: number;
}

export interface GithubKept {
  /** Signs what this connection's webhooks deliver. What an older Rome had the gateway of the
   *  GitHub App post, and is still on its way, is signed with it too. */
  secret: string;
  /** Where the deliveries of its repositories go: those of the GitHub App to the one URL for
   *  Rome Cloud, and a webhook's to the connection's own. */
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

/** The keys of the targets a delivery is of. A repository that was renamed can be two of them, by
 *  its older name and by its new one. */
function keysOf(
  targets: GithubKept["targets"],
  { headers }: MailboxDelivery,
  { repository, organization }: Record<string, unknown>,
  isOwn: boolean,
): string[] {
  const { id, full_name } = (repository ?? {}) as { id?: unknown; full_name?: unknown };
  const named = keyOf({ repo: String(full_name) });
  const which = (fits: (followed: Followed, key: string) => boolean) =>
    Object.keys(targets).filter((key) => fits(targets[key], key));

  if (headerOf(headers, GATEWAY_HEADER) === undefined) {
    // Whichever webhook brings it, also one that was ended or replaced since: an event has one
    // id at all of them, so it is told once.
    const { login } = (organization ?? {}) as { login?: unknown };
    const hookId = Number(headerOf(headers, HOOK_ID_HEADER));
    return [named, keyOf({ org: String(login) }), ...which(({ hook }) => hook?.id === hookId)];
  }
  // A target with a webhook has the same event from that.
  const byId = which(
    ({ hook, repositoryId }) => !hook && repositoryId !== undefined && repositoryId === id,
  );
  if (byId.length > 0) return byId;
  // Its id is not recorded yet, or another repository took the name that was subscribed to.
  const byName = which(({ hook }, key) => !hook && key === named);
  if (byName.length > 0 || !isOwn) return byName;
  // Renamed, and signed for this connection before any id was recorded.
  return which(({ hook, repositoryId }) => !hook && repositoryId === undefined);
}

/** Reads a delivery, whichever way it comes. */
export const readGithubRequest: ReadWebhookRequest<GithubKept> = (
  request,
  { data, syncBy },
  { wanted, cloudSecret },
) => {
  const own = readDelivery(request, data.secret);
  const event = own ?? readDelivery(request, cloudSecret);
  if (!event) return null;
  if (event === "ping") return { data, syncBy, events: [] };
  const keys = keysOf(data.targets, request, event.data, own !== null);
  // Signed with Rome's one secret, it is some other account's.
  if (!own && !keys.some((key) => key in data.targets)) return null;
  const isWanted = keys.some((key) => {
    const events = wanted.flatMap((each) => (keyOf(targetOf(each)) === key ? each.event : []));
    const earlier = data.targets[key]?.hook?.earlier ?? [];
    return events.length > 0 && covers([...events, ...earlier], event.name);
  });
  return { data, syncBy, events: isWanted ? [event] : [] };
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
    to: { url: string; secret: string; cloud: CloudEndpoint },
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
            const repositoryId = yield* app.gateway.follow(app.repo, to.cloud);
            return {
              followed: {
                events,
                sure: true,
                checkedAt: now,
                ...(repositoryId === undefined ? {} : { repositoryId }),
              },
              refused: [],
            };
          }
          const hooks = yield* hooksOf(ask, target);
          mayHaveWritten = true;
          const { hook, others } = yield* keepHook(ask, target, hooks, {
            events,
            asked: before?.events ?? [],
            url: to.url,
            secret: to.secret,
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
              followed: { ...before, events, sure: false, checkedAt: 0 },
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
              return Effect.map(keep(others, before, to, moved), (settled) => ({
                ...settled,
                refused: [...refuse(message), ...settled.refused],
              }));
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

    sync: ({ wanted, url, cloud, known }) =>
      Effect.gen(function* () {
        const before = known?.data;
        const secret = before?.secret ?? randomBytes(32).toString("hex");
        const kept: GithubKept = { secret, url: gateway ? cloud.url : url, targets: {} };
        const moved = before !== undefined && before.url !== kept.url;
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
              mine
                ? keep(mine, followed, { url, secret, cloud }, moved)
                : end(key, followed as Followed, url),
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
        const refused = settled.flatMap((each) => each.refused);
        const checkAgain = Math.min(Date.now(), ...checked) + CHECK_EVERY_MS;
        return {
          events: [],
          refused,
          data: kept,
          syncBy: unanswered
            ? Date.now() + AGAIN_MS
            : refused.length > 0
              ? Math.min(Date.now() + REFUSED_AGAIN_MS, checkAgain)
              : checkAgain,
        };
      }),
  };
}
