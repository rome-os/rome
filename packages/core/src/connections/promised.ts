// Promises that a connection kind calls, as Effects.

import { Deferred, Effect, type Scope } from "effect";
import { CredentialRejected } from "./errors.js";
import type { MessagingClient, ReceiveFault } from "./messaging/adapter.js";

/** A call made by a promise. It fails with what the promise rejects with, and
 *  an interrupt aborts `signal`. */
export function promised<A>(call: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, Error> {
  // Effect gives no signal to a function that declares no parameter.
  return Effect.tryPromise({ try: (signal) => call(signal), catch: (error) => error as Error });
}

/** A transport with a start and a stop, as `MessagingClient.receive` runs it. It ends with
 *  the first `Disconnected` it tells, and goes on after a refused credential:
 *  the client may meet the refusal again, and then reports it again. For the kinds not yet on Effect
 *  (https://github.com/rome-os/rome/issues/3984). */
export function promisedTransport(transport: {
  rejected: Parameters<MessagingClient["receive"]>[1];
  start(fault: (fault: ReceiveFault) => void): void;
  stop(): Promise<void>;
}): Effect.Effect<never, ReceiveFault, Scope.Scope> {
  return Effect.gen(function* () {
    const failed = yield* Deferred.make<never, ReceiveFault>();
    // Before the start, so a start that throws halfway is stopped too.
    yield* Effect.addFinalizer(() => Effect.promise(() => transport.stop()));
    transport.start((fault) => {
      if (fault instanceof CredentialRejected) transport.rejected(fault);
      else Deferred.doneUnsafe(failed, Effect.fail(fault));
    });
    return yield* Deferred.await(failed);
  });
}
