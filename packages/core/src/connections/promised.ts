// Promises that a connection kind calls, as Effects.

import { Deferred, Effect, type Scope } from "effect";
import { CredentialRejected } from "./errors.js";
import type { Pull, Puller } from "./pull.js";
import type { StreamFault, TalkerEvents } from "./types.js";

/** A call made by a promise. It fails with what the promise rejects with, and
 *  an interrupt aborts `signal`. */
export function promised<A>(call: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, Error> {
  // Effect gives no signal to a function that declares no parameter.
  return Effect.tryPromise({ try: (signal) => call(signal), catch: (error) => error as Error });
}

/** A transport with a start and a stop, as `Talker.run` runs it. It ends with
 *  the first `Disconnected` it tells, and goes on after a refused credential:
 *  the talker may meet the refusal again, and then reports it again. For the kinds not yet on Effect
 *  (https://github.com/rome-os/rome/issues/3984). */
export function promisedTransport(transport: {
  rejected: TalkerEvents["rejected"];
  start(fault: (fault: StreamFault) => void): void;
  stop(): Promise<void>;
}): Effect.Effect<never, StreamFault, Scope.Scope> {
  return Effect.gen(function* () {
    const failed = yield* Deferred.make<never, StreamFault>();
    // Before the start, so a start that throws halfway is stopped too.
    yield* Effect.addFinalizer(() => Effect.promise(() => transport.stop()));
    transport.start((fault) => {
      if (fault instanceof CredentialRejected) transport.rejected(fault);
      else Deferred.doneUnsafe(failed, Effect.fail(fault));
    });
    return yield* Deferred.await(failed);
  });
}

/** A pull that answers with promises, as a Session offers it. For the kinds not
 *  yet on Effect (https://github.com/rome-os/rome/issues/3984). */
export function promisedPull(pull: Pull): Puller {
  return {
    address: () => promised((signal) => pull.address(signal)),
    list: (ask) => promised((signal) => pull.list({ ...ask, signal })),
    read: (ids, opts) => promised((signal) => pull.read(ids, signal, opts)),
    ...(pull.backgroundWaitMs ? { backgroundWaitMs: pull.backgroundWaitMs } : {}),
  };
}
