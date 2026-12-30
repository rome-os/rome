// Runs what brings a connection's events: one `followEvents` for each connection that
// has something wanted: the stored subscriptions, and what is listened to now
// (listening.ts).
//
// Each connection has one fiber (`#follow`), and only that fiber runs `followEvents`,
// so two never run at once. Everything else tells it the news through a queue, and it
// then starts over with what is wanted and connected at that moment. A subscription is
// therefore stored before the fiber is told of it.

import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { Cause, Data, Deferred, Effect, Exit, Latch, Queue, Scope, Semaphore } from "effect";
import type { Event } from "../../events/events.js";
import { createLogger } from "../../logger.js";
import { CredentialRejected } from "../errors.js";
import {
  type EventSource,
  NoAnswer,
  type Progress,
  type ServiceClient,
} from "../service-adapter.js";
import type { HeldConnection, HeldConnections } from "./connections.js";

const log = createLogger("connection-events");

/** Who publishes the events. Routines can match on it, so it is the same for every service. */
export const EVENT_PUBLISHER = "connector";
/** How long `subscribe` waits for the service, its turn included. */
export const ANSWER_LIMIT_MS = 30_000;
/** How long a `followEvents` that ended waits for a change before it runs again. */
const AGAIN_MS = 60_000;

/** Why a source is not had, when the service said nothing within `ANSWER_LIMIT_MS`. */
export const didNotAnswer = (label: string) =>
  `${label} did not answer within ${ANSWER_LIMIT_MS / 1000} seconds.`;

type FollowEvents = ServiceClient["followEvents"];

/** What someone in Rome asked for. */
export interface Subscription extends EventSource {
  id: string;
  service: string;
  account: string;
}

export interface EventStore {
  subscription(id: string): Subscription | undefined;
  subscriptionsTo(service: string): Subscription[];
  putSubscription(subscription: Subscription): void;
  removeSubscription(id: string): void;
  /** Null when there is none. */
  syncStateOf(connectionId: string): unknown;
  /** Null removes it. Throws for a connection that is gone. */
  putSyncState(connectionId: string, state: unknown): void;
}

export interface EventsDeps {
  store: EventStore;
  /** Tells of the clients connections act through. */
  clients: {
    /** Hears of a connection each time its client is replaced or ends, and once it is gone. */
    onClientChange(heard: (connectionId: string) => void): void;
    /** Runs `end` in each disconnect while the service can still be asked, and
     *  interrupts it when it takes too long. */
    onDisconnect(
      end: (connectionId: string, followEvents: FollowEvents) => Effect.Effect<void>,
    ): void;
  };
  /** Runs `write` in one transaction. */
  transaction(write: () => void): void;
  /** Publishes in the transaction that is open. */
  publish(event: {
    name: string;
    source: string;
    id: string;
    payload: Record<string, unknown>;
  }): void;
  /** `Events.listen`. */
  listen(topic: string, listener: (event: Event) => void): () => void;
}

/** What is listened to now. */
export interface Listened {
  sourcesOf(connectionId: string): EventSource[];
  /** Hears that a service answered, or that a connection is not what it was. */
  look(): void;
}

export class SourceRefused extends Data.TaggedError("SourceRefused")<{
  readonly message: string;
}> {}

type Heard = Deferred.Deferred<Progress["refused"], CredentialRejected | NoAnswer>;

/** Why a connection's fiber starts over. */
type News =
  | { what: "client changed" }
  | { what: "subscriptions changed" }
  /** `heard` waits for the first save that follows it. */
  | { what: "subscribed"; heard: Heard }
  /** `ended` is done when the service sends no more, or when nobody waits for that. */
  | { what: "disconnecting"; followEvents: FollowEvents; ended: Deferred.Deferred<void> };

interface Follower {
  news: Queue.Queue<News>;
  /** One `subscribe` at a time, so that each one that fails knows what to put back. */
  turn: Semaphore.Semaphore;
  /** What the fiber acts on now. Null until it runs. */
  asked: EventSource[] | null;
  /** What the service said, of those in `asked` that it has answered for. */
  answer: { to: EventSource[]; refused: Progress["refused"] };
}

const NO_ANSWER: Follower["answer"] = { to: [], refused: [] };

export const sameAccount = (one: string, other: string) =>
  one.toLowerCase() === other.toLowerCase();

export class Following {
  /** Holds the fibers. */
  readonly #scope = Scope.makeUnsafe();
  readonly #started = Latch.makeUnsafe();
  readonly #followers = new Map<string, Follower>();
  /** What an event starts must not carry on the agent's turn that subscribed to it. */
  readonly #outside = AsyncLocalStorage.snapshot();

  constructor(
    private readonly held: HeldConnections,
    private readonly deps: EventsDeps,
    private readonly listened: Listened,
  ) {
    deps.clients.onClientChange((id) => {
      this.#tell(id, { what: "client changed" });
      // It can also change which account a source means that names none.
      listened.look();
    });
    deps.clients.onDisconnect((id, followEvents) => this.#endAll(id, followEvents));
  }

  start(): void {
    for (const { connectionId } of this.held.all()) this.#followerOf(connectionId);
    Latch.openUnsafe(this.#started);
  }

  stop(): Promise<void> {
    return Effect.runPromise(Scope.close(this.#scope, Exit.void));
  }

  /** Succeeds once the service has accepted it. When it fails, `id` is what it was before. */
  subscribe(
    { connectionId, service, account, label }: HeldConnection,
    id: string,
    { event, args }: EventSource,
  ): Effect.Effect<void, SourceRefused | CredentialRejected | NoAnswer> {
    const { store } = this.deps;
    // As the store gives them back, so that the two compare as equal.
    const source: EventSource = { event, args: JSON.parse(JSON.stringify(args)) };
    const asked: Subscription = { id, service, account, ...source };
    const attempt = Effect.gen({ self: this }, function* () {
      const before = store.subscription(id);
      const undo = Effect.sync(() => {
        // Only this one: `unsubscribe` may have ended it meanwhile.
        if (!isDeepStrictEqual(store.subscription(id), asked)) return;
        if (before) store.putSubscription(before);
        else store.removeSubscription(id);
        this.#tellAccount(asked);
        if (before) this.#tellAccount(before);
      });
      yield* Effect.gen({ self: this }, function* () {
        const heard = yield* Deferred.make<Progress["refused"], CredentialRejected | NoAnswer>();
        store.putSubscription(asked);
        this.#tell(connectionId, { what: "subscribed", heard });
        const refused = yield* Deferred.await(heard);
        const mine = refused.find((each) => isDeepStrictEqual(each.source, source));
        if (mine) return yield* new SourceRefused({ message: mine.message });
      }).pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : undo)));
      if (before && !(before.service === service && sameAccount(before.account, account)))
        this.#tellAccount(before);
    });
    return this.#followerOf(connectionId)
      .turn.withPermits(1)(attempt)
      .pipe(
        Effect.timeoutOrElse({
          duration: ANSWER_LIMIT_MS,
          orElse: () =>
            Effect.fail(
              new NoAnswer({
                cause: new Error(didNotAnswer(label)),
              }),
            ),
        }),
      );
  }

  unsubscribe(id: string): Effect.Effect<void> {
    return Effect.sync(() => {
      const ended = this.deps.store.subscription(id);
      if (!ended) return;
      this.deps.store.removeSubscription(id);
      this.#tellAccount(ended);
    });
  }

  /** What is wanted of `connection` now, each source once. */
  wantedOf({ connectionId, service, account }: HeldConnection): EventSource[] {
    const stored = this.deps.store
      .subscriptionsTo(service)
      .filter((each) => sameAccount(each.account, account))
      .map(({ event, args }) => ({ event, args }));
    const wanted: EventSource[] = [];
    for (const each of [...stored, ...this.listened.sourcesOf(connectionId)])
      if (!wanted.some(isSource(each))) wanted.push(each);
    return wanted;
  }

  /** Has each connection start over that is asked for something else than is wanted of it. */
  wantedChanged(): void {
    for (const each of this.held.all()) {
      const asked = this.#followers.get(each.connectionId)?.asked ?? [];
      if (!sameSources(asked, this.wantedOf(each)))
        this.#tell(each.connectionId, { what: "subscriptions changed" });
    }
  }

  /** What the service last said of a source: that it has it, or why it refuses it.
   *  Undefined while it has not answered. */
  answerTo(connectionId: string, source: EventSource): { refused?: string } | undefined {
    const { to, refused } = this.#followers.get(connectionId)?.answer ?? NO_ANSWER;
    if (!to.some(isSource(source))) return undefined;
    return { refused: refused.find((each) => isSource(source)(each.source))?.message };
  }

  /** Asks the service once more for a source that it refused. */
  askAgain(connectionId: string, source: EventSource): void {
    const follower = this.#followers.get(connectionId);
    if (!follower || this.answerTo(connectionId, source)?.refused === undefined) return;
    const { to, refused } = follower.answer;
    follower.answer = { to: to.filter((each) => !isSource(source)(each)), refused };
    this.#tell(connectionId, { what: "subscriptions changed" });
  }

  #tellAccount({ service, account }: Subscription): void {
    for (const each of this.held.all()) {
      if (each.service === service && sameAccount(each.account, account))
        this.#tell(each.connectionId, { what: "subscriptions changed" });
    }
  }

  #tell(connectionId: string, news: News): void {
    const known = this.#followers.get(connectionId);
    if (known) Queue.offerUnsafe(known.news, news);
    else this.#followerOf(connectionId, news);
  }

  #followerOf(connectionId: string, first?: News): Follower {
    const known = this.#followers.get(connectionId);
    if (known) return known;
    const follower: Follower = {
      news: Effect.runSync(Queue.unbounded<News>()),
      turn: Semaphore.makeUnsafe(1),
      asked: null,
      answer: NO_ANSWER,
    };
    // Before the fiber runs: without news, one for a connection that is gone ends at once.
    if (first) Queue.offerUnsafe(follower.news, first);
    this.#followers.set(connectionId, follower);
    this.#outside(() =>
      Effect.runSync(Effect.forkIn(this.#follow(connectionId, follower.news), this.#scope)),
    );
    return follower;
  }

  /** The fiber of one connection. It ends when the connection is gone. */
  #follow(connectionId: string, news: Queue.Queue<News>): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      /** Those the next first save answers. */
      const waiting: Heard[] = [];
      /** News taken from the queue and not yet acted on. */
      const taken: News[] = [];
      const take = Effect.uninterruptible(
        Effect.map(Queue.clear(news), (each) => void taken.push(...each)),
      );
      /** Waits for news that `matters`, or a minute. */
      const pause = (matters: (each: News) => boolean) =>
        Effect.andThen(Queue.peek(news), take).pipe(
          Effect.repeat({ until: () => taken.some(matters) }),
          Effect.timeoutOption(AGAIN_MS),
        );
      let rejectedAt = Number.NEGATIVE_INFINITY;
      for (;;) {
        yield* take;
        for (const each of taken.splice(0)) {
          if (each.what === "subscribed") waiting.push(each.heard);
          if (each.what === "disconnecting") yield* this.#endFor(connectionId, each);
        }
        const connection = this.held.all().find((each) => each.connectionId === connectionId);
        if (!connection) {
          yield* answer(waiting, Exit.fail(new CredentialRejected()));
          // Nothing runs between the two, so no news is lost.
          if (Queue.sizeUnsafe(news) > 0) continue;
          this.#followers.delete(connectionId);
          this.listened.look();
          return;
        }
        const exit = yield* Effect.exit(
          Effect.raceFirst(
            Latch.await(this.#started).pipe(Effect.andThen(this.#run(connection, waiting))),
            // It stays in the queue for the next pass.
            Effect.asVoid(Queue.peek(news)),
          ),
        );
        if (Exit.isSuccess(exit)) continue;
        const why = Cause.squash(exit.cause);
        if (!Cause.hasInterruptsOnly(exit.cause)) {
          // Nothing follows what the service had accepted until it answers again.
          this.#followerOf(connectionId).answer = NO_ANSWER;
          this.listened.look();
        }
        if (why instanceof CredentialRejected) {
          // The connection renews its credential now, or breaks, and either changes the
          // client. Until then this one is refused again. A service that refuses the
          // renewed credential too is left alone for a minute.
          const soon = Date.now() - rejectedAt < AGAIN_MS;
          rejectedAt = Date.now();
          yield* Effect.raceFirst(
            pause(({ what }) => what === "disconnecting" || (what === "client changed" && !soon)),
            Effect.catchCause(this.#receive(connection), () => Effect.never),
          );
          continue;
        }
        // An interrupt from inside is the client being closed.
        if (!Cause.hasInterruptsOnly(exit.cause)) {
          const { service, account } = connection;
          log.error("events are not followed for now", { service, account, error: String(why) });
          yield* answer(waiting, Exit.fail(new NoAnswer({ cause: why })));
        }
        yield* pause(() => true);
      }
    });
  }

  /** Follows what is wanted of `connection` now. */
  #run(connection: HeldConnection, waiting: Heard[]): Effect.Effect<never, CredentialRejected> {
    return Effect.gen({ self: this }, function* () {
      const { connectionId, followEvents } = connection;
      if (!followEvents) {
        this.#followerOf(connectionId).answer = NO_ANSWER;
        yield* answer(waiting, Exit.fail(new CredentialRejected()));
        return yield* this.#receive(connection);
      }
      if (this.#take(connection).length === 0) {
        yield* this.#end(connectionId, followEvents);
        yield* answer(waiting, Exit.succeed([]));
        return yield* Effect.never;
      }
      return yield* this.#followWith(followEvents, connection, waiting);
    });
  }

  /** Takes what comes for `connection` by itself, while it has no sign-in to ask with. */
  #receive(connection: HeldConnection): Effect.Effect<never, CredentialRejected> {
    const { followWhileBroken } = connection;
    return this.#take(connection).length > 0 && followWhileBroken
      ? this.#followWith(followWhileBroken, connection, [])
      : Effect.never;
  }

  /** Runs `follow` on what is wanted and stored now. Its first save answers `waiting`. */
  #followWith(
    follow: FollowEvents,
    connection: HeldConnection,
    waiting: Heard[],
  ): Effect.Effect<never, CredentialRejected> {
    const { connectionId, service, account } = connection;
    const wanted = this.#take(connection);
    return follow({
      wanted,
      syncState: this.deps.store.syncStateOf(connectionId),
      save: (progress) =>
        Effect.suspend(() => {
          this.#save(connection, progress);
          const follower = this.#followerOf(connectionId);
          const said = { to: wanted, refused: progress.refused };
          // Without a sign-in the service was asked nothing.
          if (follow === connection.followEvents && !isDeepStrictEqual(follower.answer, said)) {
            follower.answer = said;
            for (const { source, message } of progress.refused)
              log.warn("a service refused a subscription", {
                service,
                account,
                event: source.event,
                message,
              });
            this.listened.look();
          }
          return answer(waiting, Exit.succeed(progress.refused));
        }),
    });
  }

  /** {@link wantedOf}, for the fiber to act on. What the service said of a source that is
   *  not wanted now does not hold once it is wanted again. */
  #take(connection: HeldConnection): EventSource[] {
    const follower = this.#followerOf(connection.connectionId);
    const wanted = this.wantedOf(connection);
    follower.asked = wanted;
    const { to, refused } = follower.answer;
    follower.answer = { to: to.filter((each) => wanted.some(isSource(each))), refused };
    return wanted;
  }

  #save({ connectionId, service, account }: HeldConnection, { events, syncState }: Progress) {
    this.#outside(() =>
      this.deps.transaction(() => {
        for (const { name, id, data } of events) {
          this.deps.publish({
            name: `provider:event:${service}.${name}`,
            source: EVENT_PUBLISHER,
            id: `${service}:${account}:${id}`,
            payload: { ...data, account },
          });
        }
        this.deps.store.putSyncState(connectionId, syncState);
      }),
    );
  }

  /** Ends everything at the service, and then forgets the `syncState`. What the
   *  service still told of is not published: nobody wants it any more. */
  #end(connectionId: string, followEvents: FollowEvents): Effect.Effect<void, CredentialRejected> {
    const { store } = this.deps;
    return Effect.gen(function* () {
      const syncState = store.syncStateOf(connectionId);
      if (syncState === null) return;
      const saved = yield* Deferred.make<void>();
      yield* Effect.raceFirst(
        followEvents({
          wanted: [],
          syncState,
          save: (progress) =>
            Effect.suspend(() => {
              store.putSyncState(connectionId, progress.syncState);
              return Effect.asVoid(Deferred.succeed(saved, undefined));
            }),
        }),
        Deferred.await(saved),
      );
      store.putSyncState(connectionId, null);
    });
  }

  /** {@link #end} for a connection that is being disconnected. The fiber runs it, so
   *  that a round still on its way ends first. */
  #endAll(connectionId: string, followEvents: FollowEvents): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      if (this.deps.store.syncStateOf(connectionId) === null) return;
      const ended = yield* Deferred.make<void>();
      this.#tell(connectionId, { what: "disconnecting", followEvents, ended });
      yield* Effect.onInterrupt(Deferred.await(ended), () => {
        log.warn("a disconnected service did not stop its events in time", { connectionId });
        return Deferred.succeed(ended, undefined);
      });
    });
  }

  #endFor(
    connectionId: string,
    { followEvents, ended }: Extract<News, { what: "disconnecting" }>,
  ): Effect.Effect<void> {
    return Effect.raceFirst(Deferred.await(ended), this.#end(connectionId, followEvents)).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          log.warn("a disconnected service may still send events", {
            connectionId,
            error: String(Cause.squash(cause)),
          }),
        ),
      ),
      Effect.andThen(Effect.sync(() => this.deps.store.putSyncState(connectionId, null))),
      Effect.andThen(Deferred.succeed(ended, undefined)),
      Effect.asVoid,
    );
  }
}

const isSource = (one: EventSource) => (other: EventSource) => isDeepStrictEqual(one, other);

/** Whether both hold the same, each of them once. */
const sameSources = (one: EventSource[], other: EventSource[]) =>
  one.length === other.length && one.every((each) => other.some(isSource(each)));

/** Answers all of `waiting`, and leaves none. */
const answer = (
  waiting: Heard[],
  exit: Exit.Exit<Progress["refused"], CredentialRejected | NoAnswer>,
) => Effect.forEach(waiting.splice(0), (heard) => Deferred.done(heard, exit), { discard: true });
