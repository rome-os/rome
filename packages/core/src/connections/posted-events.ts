// What the services that post to Rome share: a URL in Rome's relay mailbox for each
// service, whose requests every connection of it is shown, the clock, and trying again.
// Each service brings only how it reads one request and how it compares itself with what
// is wanted. Only adapters use this file.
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
import type { Held } from "./types.js";

const log = createLogger("posted-events");

/** How long it waits after the service could not be asked. */
const AGAIN_MS = 60_000;
/** A timer cannot wait for more than 24 days. */
const LONGEST_SLEEP_MS = 24 * 60 * 60_000;
/** How long a request that nobody takes waits for a connection that is not there now, as after
 *  a boot. */
const BACK_WITHIN_MS = 2 * 60_000;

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

/** Where Rome Cloud posts what it passes on of a service, and what it signs that with. It keeps
 *  one URL and one secret for each Rome, so they are the same for every connection. */
export interface CloudEndpoint {
  url: string;
  secret: string;
}

/** Reads one request for one connection: what it tells of, or null when it is not for this
 *  one. The request and `known` say whose it is, and its URL does not. So it needs no sign-in.
 *  Its events are those of `wanted`, as the service may still post what nobody wants any more.
 *  A request that only says that something is new answers no events, and a `syncBy` of now. */
export type ReadWebhookRequest<Data> = (
  request: MailboxDelivery,
  known: Known<Data>,
  by: { wanted: readonly EventSource[]; cloudSecret: string },
) => Told<Data> | null;

/** What one service does itself. */
export interface PostingService<Data> {
  read: ReadWebhookRequest<Data>;
  /** Brings the service in line with `wanted`, has it post to Rome, renews what lapses, and
   *  reads what no request told of. `known` is null the first time.
   *
   *  It is never interrupted, so each call it makes needs a time limit. A failure keeps
   *  nothing of the round, and the next one gets the same `known`. So where the service may
   *  have made something and the answer was lost, `sync` succeeds, keeps that in `data` and
   *  refuses the source, with a `syncBy` soon, and the round then ends it. */
  sync(ask: {
    wanted: readonly EventSource[];
    /** For what the service posts here itself. It says which connection had it posted. */
    url: string;
    cloud: CloudEndpoint;
    known: Known<Data> | null;
  }): Effect.Effect<
    Told<Data> & Pick<Progress, "refused">,
    CredentialRejected | NoAnswer | NotSent
  >;
}

/** The `syncState` of a service that posts to Rome. */
export interface PostedSyncState<Data> extends Known<Data> {
  /** What the service accepted, and the URL of the service in the mailbox. With both
   *  unchanged, a restart asks the service nothing before `syncBy`. */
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
  /** Whether a `syncState` is stored for the connection. With none, its service was asked for
   *  nothing, so no request is for it. */
  hasSyncState(connectionId: string): boolean;
  /** See {@link PostedEvents.wantedBeside}. */
  wantedBeside(kind: string, connectionId: string): readonly EventSource[];
  /** See {@link CloudEndpoint}. */
  cloudSecret(): string;
}

interface Post {
  request: MailboxDelivery;
  answer: Deferred.Deferred<MailboxAnswer>;
}

/** One connection that takes its requests. */
interface Follower<Data> {
  posts: Queue.Queue<Post>;
  read: ReadWebhookRequest<Data>;
  wanted: readonly EventSource[];
  /** Null until the service first accepted something. Only the connection's loop writes it. */
  state: PostedSyncState<Data> | null;
  /** What the service refused of `wanted` when it was last compared. */
  refused: Progress["refused"];
  /** Whether the service has what is wanted. Until then no request is taken, as the first save
   *  tells Connections that it has, and one that is for nobody may be of what is being asked for. */
  settled: boolean;
  /** Set once it takes none any more: until when it should take them again. */
  backBy: number | null;
}

export class PostedEvents {
  /** By connection id. */
  // biome-ignore lint/suspicious/noExplicitAny: each service keeps data of its own.
  readonly #followers = new Map<string, Follower<any>>();

  /** Until when one that took none yet may start to. They all start together, however long Rome
   *  boots. */
  #startedBy = Number.POSITIVE_INFINITY;

  /** Connections whose last round did not get through, so the service may have more or
   *  less than was saved. */
  readonly #unsure = new Set<string>();

  constructor(private readonly deps: PostedEventsDeps) {}

  /** The ids of the connections of `service`, the one connected first leading, also those
   *  that need a new sign-in. */
  connectionsTo(service: string): readonly string[] {
    return this.deps.connectionsTo(service);
  }

  /** What is wanted now of the other connections of `kind`, for what they share at the
   *  service. */
  wantedBeside(kind: string, connectionId: string): readonly EventSource[] {
    return this.deps.wantedBeside(kind, connectionId);
  }

  /** Takes the requests below `service`'s name in the relay mailbox. Every connection of the
   *  service is shown each one, and more than one may take it. */
  receiver(service: string): { receive(request: MailboxDelivery): Promise<MailboxAnswer> } {
    return {
      receive: async (request) => {
        for (const [id, { backBy }] of this.#followers)
          if (backBy !== null && backBy <= Date.now()) this.#followers.delete(id);
        const answers = await Promise.all(
          this.connectionsTo(service).map((id) => this.#show(id, request)),
        );
        // Once more for all when one that it is for could not take it: whoever took it drops
        // the repeat.
        const own = answers.filter(({ mayBeOwn }) => mayBeOwn);
        for (const said of own.length > 0 ? own : answers)
          if (said.answer === "not_yet") return "not_yet";
        if (own.some(({ answer }) => answer === "taken")) return "taken";
        log.warn("mailbox request rejected: no connection takes it", { service });
        return "rejected";
      },
    };
  }

  /** What one connection answers. It says at once that a request is not its own, so one that is
   *  busy holds up no other's. */
  async #show(
    connectionId: string,
    request: MailboxDelivery,
  ): Promise<{ mayBeOwn: boolean; answer: MailboxAnswer }> {
    const follower = this.#followers.get(connectionId);
    if (!follower)
      return this.#startedBy <= Date.now()
        ? { mayBeOwn: false, answer: "rejected" }
        : { mayBeOwn: this.deps.hasSyncState(connectionId), answer: "not_yet" };
    const { posts, settled, backBy } = follower;
    const mayBeOwn = this.#read(follower, request) !== null;
    if (backBy !== null) return { mayBeOwn, answer: "not_yet" };
    if (!mayBeOwn) return { mayBeOwn, answer: settled ? "rejected" : "not_yet" };
    const answer = Deferred.makeUnsafe<MailboxAnswer>();
    Queue.offerUnsafe(posts, { request, answer });
    return { mayBeOwn, answer: await Effect.runPromise(Deferred.await(answer)) };
  }

  #read<Data>({ read, state, wanted }: Follower<Data>, request: MailboxDelivery) {
    return state && read(request, state, { wanted, cloudSecret: this.deps.cloudSecret() });
  }

  /** `ServiceClient.followEvents` of a connection of `service`. */
  follow<Data>(
    service: string,
    { connection: connectionId, broken }: Pick<Held, "connection" | "broken">,
    { read, sync }: PostingService<Data>,
  ): ServiceClient["followEvents"] {
    if (broken) return this.#receiveOnly(connectionId, read);
    const urlNow = Effect.promise(async () => {
      const mailbox = await this.deps.mailboxUrl();
      return mailbox && accountUrlOf(mailbox, service);
    });
    return ({ wanted, syncState, save }) =>
      Effect.gen({ self: this }, function* () {
        const follower = yield* this.#take(
          connectionId,
          read,
          wanted,
          syncState as PostedSyncState<Data>,
        );
        /** When the next round is due. */
        let due = 0;
        let saidNoRelay = false;

        const round = Effect.gen({ self: this }, function* () {
          // Without a mailbox, what is there can still be ended.
          const url = (yield* urlNow) ?? (wanted.length === 0 ? follower.state?.url : null);
          if (!url) {
            const refused = wanted.map((source) => ({ source, message: NO_RELAY }));
            follower.refused = refused;
            if (!saidNoRelay) yield* save({ events: [], syncState: follower.state, refused });
            saidNoRelay = true;
            due = Date.now() + AGAIN_MS;
            return;
          }
          saidNoRelay = false;
          this.#unsure.add(connectionId);
          const { events, refused, data, ...told } = yield* sync({
            wanted,
            url: accountUrlOf(url, connectionId),
            cloud: { url, secret: this.deps.cloudSecret() },
            known: follower.state,
          });
          // Reading on at once is for a service that has more to tell.
          const syncBy =
            events.length === 0 && told.syncBy <= Date.now() ? Date.now() + AGAIN_MS : told.syncBy;
          const accepted = wanted.filter(
            (each) => !refused.some(({ source }) => isDeepStrictEqual(source, each)),
          );
          const next = { data, syncBy, wanted: accepted, url };
          yield* save({ events, syncState: next, refused });
          this.#unsure.delete(connectionId);
          follower.state = next;
          follower.refused = refused;
          due = syncBy;
          follower.settled = true;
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

        const answerNext = answerOne(follower.posts, (request) =>
          Effect.gen({ self: this }, function* () {
            if (!follower.state || !follower.settled) return "not_yet";
            const { syncBy } = follower.state;
            if (!(yield* this.#readOne(follower, request, save))) return "rejected";
            // When it is late already, a round failed and waits for its minute.
            if (follower.state.syncBy < syncBy) due = Math.min(due, follower.state.syncBy);
            return "taken";
          }),
        );

        const { state } = follower;
        if (state && wanted.length > 0 && sameSources(state.wanted, wanted)) {
          // Also when it must be compared first, as at a new URL: until the service knows that,
          // it posts as before.
          follower.settled = true;
          if (!this.#unsure.has(connectionId) && state.url === (yield* urlNow)) {
            due = state.syncBy;
            yield* save({ events: [], syncState: state, refused: [] });
          }
        }
        for (;;) {
          if (due <= Date.now()) {
            yield* round;
            continue;
          }
          const posted = yield* Effect.raceFirst(
            // It stays in the queue, so an interruption here loses none.
            Effect.as(Queue.peek(follower.posts), true),
            Effect.as(Effect.sleep(Math.min(due - Date.now(), LONGEST_SLEEP_MS)), false),
          );
          if (posted) yield* answerNext;
        }
      }).pipe(Effect.scoped);
  }

  /** {@link follow} of an account whose sign-in is broken: it takes the requests `read` reads.
   *  What only says that something is new is noted, and is read once there is a sign-in. */
  #receiveOnly<Data>(
    connectionId: string,
    read: ReadWebhookRequest<Data>,
  ): ServiceClient["followEvents"] {
    return ({ wanted, syncState, save }) =>
      Effect.gen({ self: this }, function* () {
        // The service accepted nothing, so nothing comes.
        if (!syncState) return yield* Effect.never;
        const follower = yield* this.#take(
          connectionId,
          read,
          wanted,
          syncState as PostedSyncState<Data>,
        );
        follower.settled = true;
        const answerNext = answerOne(follower.posts, (request) =>
          Effect.map(this.#readOne(follower, request, save), (own) => (own ? "taken" : "rejected")),
        );
        // It stays in the queue until then, so an interruption here loses none.
        for (;;) yield* Effect.andThen(Queue.peek(follower.posts), answerNext);
      }).pipe(Effect.scoped);
  }

  /** Saves what `request` tells of, and answers whether it is for this connection. */
  #readOne<Data>(
    follower: Follower<Data>,
    request: MailboxDelivery,
    save: (progress: Progress) => Effect.Effect<void>,
  ) {
    return Effect.gen({ self: this }, function* () {
      const { state } = follower;
      const told = this.#read(follower, request);
      if (!state || !told) return false;
      const { events, data } = told;
      // A request never puts off a round.
      const next = { ...state, data, syncBy: Math.min(told.syncBy, state.syncBy) };
      yield* save({ events, syncState: next, refused: follower.refused });
      follower.state = next;
      return true;
    });
  }

  /** Shows `connectionId` its service's requests, with the mailbox drained, for as long as the
   *  scope is open. Those left at its end are sent again. */
  #take<Data>(
    connectionId: string,
    read: ReadWebhookRequest<Data>,
    wanted: readonly EventSource[],
    state: PostedSyncState<Data> | null,
  ) {
    return Effect.acquireRelease(
      Effect.gen({ self: this }, function* () {
        const posts = yield* Queue.unbounded<Post>();
        const follower: Follower<Data> = {
          posts,
          read,
          wanted,
          state,
          refused: [],
          settled: false,
          backBy: null,
        };
        this.#followers.set(connectionId, follower);
        this.#startedBy = Math.min(this.#startedBy, Date.now() + BACK_WITHIN_MS);
        return { follower, release: this.deps.claimMailbox() };
      }),
      ({ follower, release }) =>
        Effect.gen({ self: this }, function* () {
          follower.backBy = Date.now() + BACK_WITHIN_MS;
          release();
          for (const { answer } of yield* Queue.clear(follower.posts))
            yield* Deferred.succeed(answer, "not_yet");
        }),
    ).pipe(Effect.map(({ follower }) => follower));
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

const sameSources = (one: readonly EventSource[], other: readonly EventSource[]) =>
  one.length === other.length &&
  one.every((each) => other.some((another) => isDeepStrictEqual(each, another)));
