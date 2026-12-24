// What the services that post to Rome share: a URL in Rome's relay mailbox for each
// connection, the clock, and trying again. Each service brings only how it reads one
// request and how it compares itself with what is wanted. Only adapters use this file.
//
// While `followEvents` runs, one loop does everything for its connection, so a request
// is never read while the service is being compared.

import { isDeepStrictEqual } from "node:util";
import { Deferred, Effect, Queue } from "effect";
import { createLogger } from "../logger.js";
import type { CredentialRejected } from "./errors.js";
import type { NotSent } from "./http-call.js";
import { accountUrlOf, type MailboxAnswer, type MailboxDelivery } from "./mailbox.js";
import type { EventSource, NoAnswer, Progress, ServiceClient } from "./service-adapter.js";

const log = createLogger("posted-events");

/** How long it waits after the service could not be asked. */
const AGAIN_MS = 60_000;
/** A timer cannot wait for more than 24 days. */
const LONGEST_SLEEP_MS = 24 * 60 * 60_000;

export const NO_RELAY =
  "This Rome has no relay mailbox, so outside events cannot reach it. Connect it to Rome Cloud, or fix Relay health in Settings.";

/** What a service keeps of its events, as JSON, such as a signing secret and how far it
 *  was read. */
export interface Known<Data> {
  data: Data;
  /** When to compare again at the latest, in milliseconds since 1970. A few hours at most,
   *  also for what never lapses: a new URL of the mailbox is told to the service then. */
  syncBy: number;
}

/** What was learned, and what is known after it. */
export interface Told<Data> extends Known<Data> {
  events: Progress["events"];
}

/** Reads one request for one connection: what it tells of, or null when it is not for this
 *  one. `known` is enough for that, so it needs no sign-in. A request that only says that
 *  something is new answers no events, and a `syncBy` of now. */
export type ReadWebhookRequest<Data> = (
  request: MailboxDelivery,
  known: Known<Data>,
) => Told<Data> | null;

/** What one service does itself. */
export interface PostingService<Data> {
  read: ReadWebhookRequest<Data>;
  /** Brings the service in line with `wanted`, has it post to `url`, renews what lapses,
   *  and reads what no request told of. `known` is null the first time.
   *
   *  It is never interrupted, so each call it makes needs a time limit. A failure keeps
   *  nothing of the round, and the next one gets the same `known`. So where the service may
   *  have made something and the answer was lost, `sync` succeeds, keeps that in `data` and
   *  refuses the source, with a `syncBy` soon, and the round then ends it. */
  sync(ask: {
    wanted: readonly EventSource[];
    url: string;
    known: Known<Data> | null;
  }): Effect.Effect<
    Told<Data> & Pick<Progress, "refused">,
    CredentialRejected | NoAnswer | NotSent
  >;
}

/** The `syncState` of a service that posts to Rome. */
export interface PostedSyncState<Data> extends Known<Data> {
  /** What the service accepted, and the URL it posts to. With both unchanged, a restart
   *  asks the service nothing before `syncBy`. */
  wanted: readonly EventSource[];
  url: string;
}

export interface PostedEventsDeps {
  /** The URL of Rome's relay mailbox. Null while there is none. */
  mailboxUrl(): Promise<string | null>;
  /** Keeps the relay mailbox drained until the function it returns is called. */
  claimMailbox(): () => void;
  /** See {@link PostedEvents.connectionsTo}. */
  connectionsTo(service: string): readonly string[];
}

interface Post {
  request: MailboxDelivery;
  answer: Deferred.Deferred<MailboxAnswer>;
}

export class PostedEvents {
  /** The requests of each connection that is followed now, by its id. */
  readonly #followed = new Map<string, Queue.Queue<Post>>();

  /** Connections whose last round did not get through, so the service may have more or
   *  less than was saved. */
  readonly #unsure = new Set<string>();

  constructor(private readonly deps: PostedEventsDeps) {}

  /** The ids of the connections of `service`, the one connected first leading, also those
   *  that need a new sign-in. */
  connectionsTo(service: string): readonly string[] {
    return this.deps.connectionsTo(service);
  }

  /** Takes the requests below `service`'s name in the relay mailbox. */
  receiver(service: string): { receive(request: MailboxDelivery): Promise<MailboxAnswer> } {
    return {
      receive: async (request) => {
        const [connectionId, ...below] = request.path ?? [];
        if (
          !connectionId ||
          below.length > 0 ||
          !this.connectionsTo(service).includes(connectionId)
        ) {
          log.warn("mailbox request rejected: its connection is gone", { service });
          return "rejected";
        }
        const posts = this.#followed.get(connectionId);
        if (!posts) return "not_yet";
        const answer = Deferred.makeUnsafe<MailboxAnswer>();
        Queue.offerUnsafe(posts, { request, answer });
        return Effect.runPromise(Deferred.await(answer));
      },
    };
  }

  /** `ServiceClient.followEvents` of a connection of `service`. */
  follow<Data>(
    service: string,
    connectionId: string,
    { read, sync }: PostingService<Data>,
  ): ServiceClient["followEvents"] {
    const urlNow = Effect.promise(async () => {
      const mailbox = await this.deps.mailboxUrl();
      return mailbox && accountUrlOf(accountUrlOf(mailbox, service), connectionId);
    });
    return ({ wanted, syncState, save }) =>
      Effect.gen({ self: this }, function* () {
        const posts = yield* this.#take(connectionId);
        let state = syncState as PostedSyncState<Data> | null;
        /** When the next round is due. */
        let due = 0;
        let saidNoRelay = false;
        /** Whether the service has what is wanted. Until then no request is taken, as the
         *  first save tells Connections that it has. */
        let settled = false;

        const round = Effect.gen({ self: this }, function* () {
          // Without a mailbox, what is there can still be ended.
          const url = (yield* urlNow) ?? (wanted.length === 0 ? state?.url : null);
          if (!url) {
            const refused = wanted.map((source) => ({ source, message: NO_RELAY }));
            if (!saidNoRelay) yield* save({ events: [], syncState: state, refused });
            saidNoRelay = true;
            due = Date.now() + AGAIN_MS;
            return;
          }
          this.#unsure.add(connectionId);
          const { events, refused, data, ...told } = yield* sync({ wanted, url, known: state });
          // Reading on at once is for a service that has more to tell.
          const syncBy =
            events.length === 0 && told.syncBy <= Date.now() ? Date.now() + AGAIN_MS : told.syncBy;
          const accepted = wanted.filter(
            (each) => !refused.some(({ source }) => isDeepStrictEqual(source, each)),
          );
          const next = { data, syncBy, wanted: accepted, url };
          yield* save({ events, syncState: next, refused });
          this.#unsure.delete(connectionId);
          state = next;
          due = syncBy;
          settled = true;
        }).pipe(
          Effect.catchTags({
            NoAnswer: (error) => Effect.succeed(error),
            NotSent: (error) => Effect.succeed(error),
          }),
          Effect.map((failure) => {
            if (!failure) return;
            due = Date.now() + AGAIN_MS;
            log.warn("a service could not be asked about its events", {
              service,
              connectionId,
              error: String(failure.cause ?? failure),
            });
          }),
          // Stopped halfway, what the service just made would be known to nobody.
          Effect.uninterruptible,
        );

        const answerNext = answerOne(posts, (request) =>
          Effect.gen(function* () {
            if (!state || !settled) return "not_yet";
            const next = yield* readOne(read, request, state, save);
            if (!next) return "rejected";
            // When it is late already, a round failed and waits for its minute.
            if (next.syncBy < state.syncBy) due = Math.min(due, next.syncBy);
            state = next;
            return "taken";
          }),
        );

        if (
          state &&
          wanted.length > 0 &&
          sameSources(state.wanted, wanted) &&
          !this.#unsure.has(connectionId) &&
          state.url === (yield* urlNow)
        ) {
          due = state.syncBy;
          settled = true;
          yield* save({ events: [], syncState: state, refused: [] });
        }
        for (;;) {
          if (due <= Date.now()) {
            yield* round;
            continue;
          }
          const posted = yield* Effect.raceFirst(
            // It stays in the queue, so an interruption here loses none.
            Effect.as(Queue.peek(posts), true),
            Effect.as(Effect.sleep(Math.min(due - Date.now(), LONGEST_SLEEP_MS)), false),
          );
          if (posted) yield* answerNext;
        }
      }).pipe(Effect.scoped);
  }

  /** `ServiceAdapter.followWhileBroken` of a service whose requests `read` reads. What only says
   *  that something is new is noted, so that `follow` reads it once there is a sign-in. */
  followWhileBroken<Data>(
    connectionId: string,
    read: ReadWebhookRequest<Data>,
  ): ServiceClient["followEvents"] {
    return ({ syncState, save }) =>
      Effect.gen({ self: this }, function* () {
        const posts = yield* this.#take(connectionId);
        let state = syncState as PostedSyncState<Data> | null;
        const answerNext = answerOne(posts, (request) =>
          Effect.gen(function* () {
            const next = state && (yield* readOne(read, request, state, save));
            if (!next) return "rejected";
            state = next;
            return "taken";
          }),
        );
        // It stays in the queue until then, so an interruption here loses none.
        for (;;) yield* Effect.andThen(Queue.peek(posts), answerNext);
      }).pipe(Effect.scoped);
  }

  /** The requests of `connectionId`, and a drained mailbox, for as long as the scope is open.
   *  Those left at its end are sent again. */
  #take(connectionId: string) {
    return Effect.acquireRelease(
      Effect.gen({ self: this }, function* () {
        const posts = yield* Queue.unbounded<Post>();
        this.#followed.set(connectionId, posts);
        return { posts, release: this.deps.claimMailbox() };
      }),
      ({ posts, release }) =>
        Effect.gen({ self: this }, function* () {
          this.#followed.delete(connectionId);
          release();
          for (const { answer } of yield* Queue.clear(posts))
            yield* Deferred.succeed(answer, "not_yet");
        }),
    ).pipe(Effect.map(({ posts }) => posts));
  }
}

/** Takes the next request, and has it answered as `answerOf` says. A stop waits for it. */
const answerOne = (
  posts: Queue.Queue<Post>,
  answerOf: (request: MailboxDelivery) => Effect.Effect<MailboxAnswer>,
) =>
  Effect.gen(function* () {
    const { request, answer } = yield* Queue.take(posts);
    // A throw fails the request, and the relay sends it again.
    yield* Deferred.done(answer, yield* Effect.exit(answerOf(request)));
  }).pipe(Effect.uninterruptible);

/** Saves what `request` tells of, and answers the state after it, or null when it is not for
 *  this connection. */
const readOne = <Data>(
  read: ReadWebhookRequest<Data>,
  request: MailboxDelivery,
  state: PostedSyncState<Data>,
  save: (progress: Progress) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const told = read(request, state);
    if (!told) return null;
    const { events, data } = told;
    // A request never puts off a round.
    const next = { ...state, data, syncBy: Math.min(told.syncBy, state.syncBy) };
    yield* save({ events, syncState: next, refused: [] });
    return next;
  });

const sameSources = (one: readonly EventSource[], other: readonly EventSource[]) =>
  one.length === other.length &&
  one.every((each) => other.some((another) => isDeepStrictEqual(each, another)));
