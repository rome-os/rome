// Runs what brings a connection's events: one `followEvents` for each connection that
// has something subscribed to.
//
// Each connection has one fiber (`#follow`), and only that fiber runs `followEvents`,
// so two never run at once. Everything else tells it the news through a queue, and it
// then starts over with what is stored and connected at that moment. A subscription is
// therefore stored before the fiber is told of it.

import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { Cause, Data, Deferred, Effect, Exit, Latch, Queue, Scope, Semaphore } from "effect";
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
const PUBLISHER = "connector";
/** How long `subscribe` waits for the service, its turn included. */
const ANSWER_LIMIT_MS = 30_000;
/** How long a `followEvents` that ended waits for a change before it runs again. */
const AGAIN_MS = 60_000;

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
    /** Hears of a connection each time its client is replaced or ends. */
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
}

export class SourceRefused extends Data.TaggedError("SourceRefused")<{
  readonly message: string;
}> {}

type Heard = Deferred.Deferred<Progress["refused"], CredentialRejected | NoAnswer>;

/** Why a connection's fiber starts over. */
type News =
  | { what: "changed" }
  /** `heard` waits for the first save that follows it. */
  | { what: "subscribed"; heard: Heard }
  /** `ended` is done when the service sends no more, or when nobody waits for that. */
  | { what: "disconnecting"; followEvents: FollowEvents; ended: Deferred.Deferred<void> };

interface Follower {
  news: Queue.Queue<News>;
  /** One `subscribe` at a time, so that each one that fails knows what to put back. */
  turn: Semaphore.Semaphore;
}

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
  ) {
    deps.clients.onClientChange((id) => this.#tell(id, { what: "changed" }));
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
    source: EventSource,
  ): Effect.Effect<void, SourceRefused | CredentialRejected | NoAnswer> {
    const { store } = this.deps;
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
                cause: new Error(
                  `${label} did not answer within ${ANSWER_LIMIT_MS / 1000} seconds.`,
                ),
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

  #tellAccount({ service, account }: Subscription): void {
    for (const each of this.held.all()) {
      if (each.service === service && sameAccount(each.account, account))
        this.#tell(each.connectionId, { what: "changed" });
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
      let rejectedAt = Number.NEGATIVE_INFINITY;
      for (;;) {
        for (const each of yield* Queue.clear(news)) {
          if (each.what === "subscribed") waiting.push(each.heard);
          if (each.what === "disconnecting") yield* this.#endFor(connectionId, each);
        }
        const connection = this.held.all().find((each) => each.connectionId === connectionId);
        if (!connection) {
          yield* answer(waiting, Exit.fail(new CredentialRejected()));
          // Nothing runs between the two, so no news is lost.
          if (Queue.sizeUnsafe(news) > 0) continue;
          this.#followers.delete(connectionId);
          return;
        }
        // The news stays in the queue for the next pass.
        const changed = Effect.asVoid(Queue.peek(news));
        const exit = yield* Effect.exit(
          Effect.raceFirst(
            Latch.await(this.#started).pipe(Effect.andThen(this.#run(connection, waiting))),
            changed,
          ),
        );
        if (Exit.isSuccess(exit)) continue;
        const again = Effect.sleep(AGAIN_MS);
        const why = Cause.squash(exit.cause);
        if (why instanceof CredentialRejected) {
          // The connection renews its credential now, or breaks, and either is news. A
          // service that refuses each renewed credential too is not asked without a pause.
          const soon = Date.now() - rejectedAt < AGAIN_MS;
          rejectedAt = Date.now();
          yield* soon ? again : Effect.raceFirst(again, changed);
          continue;
        }
        // An interrupt from inside is the client being closed.
        if (!Cause.hasInterruptsOnly(exit.cause)) {
          const { service, account } = connection;
          log.error("events are not followed for now", { service, account, error: String(why) });
          yield* answer(waiting, Exit.fail(new NoAnswer({ cause: why })));
        }
        yield* Effect.raceFirst(again, changed);
      }
    });
  }

  /** Follows what is wanted of `connection` now. */
  #run(connection: HeldConnection, waiting: Heard[]): Effect.Effect<never, CredentialRejected> {
    return Effect.gen({ self: this }, function* () {
      const { connectionId, service, account, followEvents } = connection;
      if (!followEvents) {
        yield* answer(waiting, Exit.fail(new CredentialRejected()));
        return yield* Effect.never;
      }
      const wanted: EventSource[] = [];
      for (const { event, args, ...by } of this.deps.store.subscriptionsTo(service)) {
        if (sameAccount(by.account, account) && !wanted.some(isSource({ event, args })))
          wanted.push({ event, args });
      }
      if (wanted.length === 0) {
        yield* this.#end(connectionId, followEvents);
        yield* answer(waiting, Exit.succeed([]));
        return yield* Effect.never;
      }
      return yield* followEvents({
        wanted,
        syncState: this.deps.store.syncStateOf(connectionId),
        save: (progress) =>
          Effect.suspend(() => {
            this.#save(connection, progress);
            for (const { source, message } of progress.refused)
              log.warn("a service refused a subscription", {
                service,
                account,
                event: source.event,
                message,
              });
            return answer(waiting, Exit.succeed(progress.refused));
          }),
      });
    });
  }

  #save({ connectionId, service, account }: HeldConnection, { events, syncState }: Progress) {
    this.#outside(() =>
      this.deps.transaction(() => {
        for (const { name, id, data } of events) {
          this.deps.publish({
            name: `provider:event:${service}.${name}`,
            source: PUBLISHER,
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
      yield* Effect.onInterrupt(Deferred.await(ended), () => Deferred.succeed(ended, undefined));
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

/** Answers all of `waiting`, and leaves none. */
const answer = (
  waiting: Heard[],
  exit: Exit.Exit<Progress["refused"], CredentialRejected | NoAnswer>,
) => Effect.forEach(waiting.splice(0), (heard) => Deferred.done(heard, exit), { discard: true });
