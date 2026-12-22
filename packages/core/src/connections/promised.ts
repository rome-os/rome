// Promises that a connection kind calls, as Effects.

import { Deferred, Effect, type Scope } from "effect";
import type { StreamFault } from "./types.js";

/** A call made by a promise. It fails with what the promise rejects with, and
 *  an interrupt aborts `signal`. */
export function promised<A>(call: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({ try: call, catch: (error) => error as Error });
}

/** A transport with a start and a stop, as `Talker.run` runs it. The first
 *  fault it tells ends it. For the kinds not yet on Effect
 *  (https://github.com/rome-os/rome/issues/3984). */
export function promisedTransport(transport: {
  start(fault: (fault: StreamFault) => void): void;
  stop(): Promise<void>;
}): Effect.Effect<never, StreamFault, Scope.Scope> {
  return Effect.gen(function* () {
    const failed = yield* Deferred.make<never, StreamFault>();
    // Before the start, so a start that throws halfway is stopped too.
    yield* Effect.addFinalizer(() => Effect.promise(() => transport.stop()));
    transport.start((fault) => Deferred.doneUnsafe(failed, Effect.fail(fault)));
    return yield* Deferred.await(failed);
  });
}
