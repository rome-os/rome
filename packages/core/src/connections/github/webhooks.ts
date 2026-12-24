// Rome's own webhook on a GitHub repository or organization: one per target, which
// delivers what everyone in Rome wants of it.

import { Data, Effect } from "effect";
import { getConfiguredInstanceOrigin } from "../../instance/rome-cloud-origin.js";
import type { HttpCall, HttpResponse } from "../http-call.js";
import { EVERY_EVENT, type GithubTarget } from "./events.js";

export interface GithubHook {
  id: number;
  active?: boolean;
  events?: string[];
  config?: { url?: string };
}

/** Calls GitHub as the connected account, and fails when no answer came. */
export type AskGithub<E> = (call: HttpCall) => Effect.Effect<HttpResponse, E>;

/** GitHub refused the call. */
export class GithubRefused extends Data.TaggedError("GithubRefused")<{
  readonly status: number;
  readonly message: string;
  /** It says nothing of the call itself: GitHub is down or has had too many calls. */
  readonly passing: boolean;
}> {}

const PAGE = 100;

/** GitHub's own words, with what it found wrong in each field. */
function refusalOf({ status, data, headers }: HttpResponse): GithubRefused {
  const { message, errors } = (data ?? {}) as { message?: unknown; errors?: unknown };
  const words = typeof message === "string" ? message : `HTTP ${status}`;
  const tooMany =
    headers["x-ratelimit-remaining"] === "0" ||
    headers["retry-after"] !== undefined ||
    /rate limit/i.test(words);
  return new GithubRefused({
    status,
    message: Array.isArray(errors)
      ? `${words}: ${errors.map((error) => JSON.stringify(error)).join(", ")}`
      : words,
    passing: status >= 500 || status === 429 || (status === 403 && tooMany),
  });
}

const answerTo = <E>(
  ask: AskGithub<E>,
  call: HttpCall,
): Effect.Effect<unknown, E | GithubRefused> =>
  Effect.flatMap(ask(call), (answer) =>
    answer.status >= 400 ? Effect.fail(refusalOf(answer)) : Effect.succeed(answer.data),
  );

const pathOf = (target: GithubTarget) =>
  "repo" in target
    ? `/repos/${target.repo.split("/").map(encodeURIComponent).join("/")}`
    : `/orgs/${encodeURIComponent(target.org)}`;

/** GitHub's own spelling of the target, which its events carry. */
export const canonicalName = <E>(ask: AskGithub<E>, target: GithubTarget) =>
  Effect.map(answerTo(ask, { method: "GET", path: pathOf(target) }), (data) => {
    const { full_name, login } = data as { full_name: string; login: string };
    return "repo" in target ? full_name : login;
  });

export const hooksOf = <E>(ask: AskGithub<E>, target: GithubTarget) =>
  Effect.gen(function* () {
    const hooks: GithubHook[] = [];
    for (let page = 1; ; page++) {
      const path = `${pathOf(target)}/hooks?per_page=${PAGE}&page=${page}`;
      const found = (yield* answerTo(ask, { method: "GET", path })) as GithubHook[];
      hooks.push(...found);
      if (found.length < PAGE) return hooks;
    }
  });

/** Where webhooks posted that an older Rome made and nobody recorded: at the mailbox
 *  itself, below it without a connection, and at this Rome's own address. */
export function isFormerUrl(url: string | undefined, mailbox: string): boolean {
  const origin = getConfiguredInstanceOrigin();
  return (
    url !== undefined &&
    [
      mailbox,
      `${mailbox}/github`,
      `${mailbox}/apps/connector/github`,
      ...(origin ? [`${origin}/api/app-api/connector/webhook`] : []),
    ].includes(url)
  );
}

/** Tells Rome's webhooks by their URLs, from the `…/github/<connection id>` of one
 *  connection. A webhook of a connection that is gone counts too, as nobody else ends it.
 *  The others that are `connected` keep their own, and those an older Rome made are the
 *  first one's: it had one account then. One being disconnected is in `connected` no more. */
function urlsBeside(url: string, connected: readonly string[]) {
  const service = url.slice(0, url.lastIndexOf("/"));
  const mailbox = service.slice(0, service.lastIndexOf("/"));
  const isBeside = (each: string | undefined) => each?.startsWith(`${service}/`) === true;
  const isAnothers = (each: string | undefined) =>
    each !== url && connected.some((id) => each === `${service}/${id}`);
  const isMade = (each: string | undefined) => isBeside(each) && !isAnothers(each);
  const isFirst = connected.length === 0 || url === `${service}/${connected[0]}`;
  const isFormer = (each: string | undefined) => isFirst && isFormerUrl(each, mailbox);
  return {
    isFormer,
    isMade,
  };
}

/** All of `lists`, in one order. */
export const unionEvents = (...lists: (readonly string[])[]): string[] => {
  const all = new Set(lists.flat());
  return all.has(EVERY_EVENT) ? [EVERY_EVENT] : [...all].sort();
};

/** What Rome knows of its webhook on a target. */
export interface KnownHook {
  id: number;
  /** The events it had that Rome did not record, which stay as someone may want them. */
  earlier: readonly string[];
}

/**
 * Has Rome's one webhook on the target deliver `events`, and answers it. One an older Rome
 * made moves to `url` and keeps its events. The `others` of Rome's are then for the caller to
 * delete: this one delivers their events too. One of a connection that is gone is always among
 * them, as its disconnect may still be deleting it, and its events were that account's. A failure of `hooks`, which reads what is there,
 * comes before anything is written.
 */
export const keepHook = <E>(
  ask: AskGithub<E>,
  target: GithubTarget,
  hooks: readonly GithubHook[],
  wanted: {
    events: readonly string[];
    /** What Rome asked for before without hearing whether GitHub took it. */
    asked: readonly string[];
    /** `…/github/<connection id>` in the relay mailbox. */
    url: string;
    secret: string;
    known?: KnownHook;
    /** The webhook may have another secret, as GitHub does not tell. */
    rewrite: boolean;
    /** The ids of the connections to GitHub, the one connected first leading. */
    connected: readonly string[];
  },
): Effect.Effect<{ hook: KnownHook; others: number[] }, E | GithubRefused> =>
  Effect.gen(function* () {
    const { url, secret, known } = wanted;
    const hooksPath = `${pathOf(target)}/hooks`;
    const { isFormer, isMade } = urlsBeside(url, wanted.connected);
    const rank = ({ id, config }: GithubHook) =>
      id === known?.id ? 0 : config?.url === url ? 1 : 2;

    const ours = hooks
      .filter(({ id, config }) => id === known?.id || config?.url === url || isFormer(config?.url))
      .sort((a, b) => rank(a) - rank(b));
    const left = hooks.filter((each) => !ours.includes(each) && isMade(each.config?.url));
    const earlier = unionEvents(
      known?.earlier ?? [],
      ...ours
        .filter(
          ({ id, active, config }) =>
            active !== false && (id !== known?.id || isFormer(config?.url)),
        )
        .map(({ events, config }) =>
          (events ?? []).filter((each) => isFormer(config?.url) || !wanted.asked.includes(each)),
        ),
    );
    const events = unionEvents(wanted.events, earlier);
    const body = {
      active: true,
      events,
      config: { url, content_type: "json", secret, insecure_ssl: "0" },
    };
    const create = Effect.map(
      answerTo(ask, { method: "POST", path: hooksPath, body: { name: "web", ...body } }),
      (made) => (made as GithubHook).id,
    );

    const [kept, ...rest] = ours;
    const others = [...rest, ...left].map((other) => other.id);
    if (!kept) return { hook: { id: yield* create, earlier }, others };
    const same =
      !wanted.rewrite &&
      kept.active !== false &&
      kept.config?.url === url &&
      unionEvents(kept.events ?? []).join() === events.join();
    const id = same
      ? kept.id
      : yield* answerTo(ask, { method: "PATCH", path: `${hooksPath}/${kept.id}`, body }).pipe(
          Effect.as(kept.id),
          // Only a webhook that is gone is replaced. A new one would be refused for the same
          // reason, such as an event GitHub does not know.
          Effect.catchIf(isGone, () => create),
          Effect.catch((error) =>
            kept.config?.url === url || (error instanceof GithubRefused && !error.passing)
              ? Effect.fail(error)
              : hasMoved(ask, target, kept.id, url).pipe(
                  Effect.flatMap((moved) => (moved ? Effect.succeed(kept.id) : Effect.fail(error))),
                ),
          ),
        );
    return { hook: { id, earlier }, others };
  });

/** Whether the webhook posts to `url`, asked when the answer to its move was lost. Taken for
 *  not moved, it would be deleted with the events nobody recorded. */
const hasMoved = <E>(ask: AskGithub<E>, target: GithubTarget, id: number, url: string) =>
  hooksOf(ask, target).pipe(
    Effect.map((hooks) => hooks.some((each) => each.id === id && each.config?.url === url)),
    Effect.catch(() => Effect.succeed(false)),
  );

const isGone = (error: unknown): boolean =>
  error instanceof GithubRefused && [404, 410].includes(error.status);

/** Deletes the webhook. One that is gone already is a success. */
export const removeHook = <E>(ask: AskGithub<E>, target: GithubTarget, id: number) =>
  answerTo(ask, { method: "DELETE", path: `${pathOf(target)}/hooks/${id}` }).pipe(
    Effect.asVoid,
    Effect.catchIf(isGone, () => Effect.void),
  );

/** Deletes the target's webhooks that `isOurs` tells, and answers how many. */
export const removeHooks = <E>(
  ask: AskGithub<E>,
  target: GithubTarget,
  isOurs: (url: string | undefined) => boolean,
) =>
  Effect.gen(function* () {
    const ours = (yield* hooksOf(ask, target)).filter(({ config }) => isOurs(config?.url));
    for (const { id } of ours) yield* removeHook(ask, target, id);
    return ours.length;
  });

/** {@link removeHooks} for all that {@link keepHook} may have made for the connection at `url`.
 *  One still at an older URL was not touched, and stays. `connected` is asked once the webhooks
 *  are read, so one of a connection made meanwhile stays too. */
export const removeMadeHooks = <E>(
  ask: AskGithub<E>,
  target: GithubTarget,
  url: string,
  connected: () => readonly string[],
) => Effect.asVoid(removeHooks(ask, target, (each) => urlsBeside(url, connected()).isMade(each)));
