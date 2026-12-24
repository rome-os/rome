// Where a messaging client's Effects meet callers outside Effect. The registry
// has a client receive and answers its callers through this file. An actor's: act.ts.

import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { createLogger } from "../../logger.js";
import { CredentialRejected, Disconnected } from "../errors.js";
import type { Message } from "../messaging/message.js";
import type { MessagingClient, ReceiveFault } from "../messaging/adapter.js";
import { makeFiberRuntime } from "./fibers.js";

const log = createLogger("messaging");
const runtime = makeFiberRuntime();

/** What a caller outside Effect gets for `T`: an Effect's result as a
 *  promise, anything else as it is. */
export type Settled<T> = T extends Effect.Effect<infer A, infer _E> ? Promise<A> : T;

/** `answer` for a caller outside Effect. An Effect starts now, and its promise
 *  rejects with the error it failed with, or with the reason of the `signal`
 *  that stopped it. */
export function settled<T>(answer: T, signal?: AbortSignal): Settled<T> {
  if (!Effect.isEffect(answer)) return answer as Settled<T>;
  return run(answer as Effect.Effect<unknown, unknown>, signal) as Settled<T>;
}

async function run(effect: Effect.Effect<unknown, unknown>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const exit = await runtime.runPromiseExit(effect, signal ? { signal } : undefined);
  if (Exit.isSuccess(exit)) return exit.value;
  // A failure from before the abort keeps its error.
  throw signal?.aborted && Cause.hasInterruptsOnly(exit.cause)
    ? signal.reason
    : Cause.squash(exit.cause);
}

/**
 * Has `client` receive until it ends or the returned stop is called. `fault` hears
 * each credential it reports rejected, and the fault it ends with. The fault is
 * told before what the client acquired is released, so a slow release hides no
 * fault. The stop settles once all of it is released.
 */
export function receiveOn(
  client: Pick<MessagingClient, "receive">,
  deliver: (message: Message) => void,
  fault: (fault: ReceiveFault) => void,
): () => Promise<void> {
  const scope = Scope.makeUnsafe();
  const tell = (cause: Cause.Cause<ReceiveFault>) => {
    const error = Cause.squash(cause);
    const known = error instanceof CredentialRejected || error instanceof Disconnected;
    if (!known) log.error("a messaging client ended with an unexpected error", { error });
    fault(known ? error : new Disconnected(error));
  };
  const release = (exit: Exit.Exit<never, ReceiveFault>) =>
    Scope.close(scope, exit).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          log.warn("a messaging client did not stop cleanly", {
            error: String(Cause.squash(cause)),
          }),
        ),
      ),
    );
  const running = runtime.runFork(
    Effect.suspend(() => client.receive(deliver, fault)).pipe(
      Scope.provide(scope),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return release(exit);
        const { cause } = exit;
        // In a later turn: the client may end before the caller holds its stop.
        return Effect.promise(() => Promise.resolve()).pipe(
          Effect.andThen(Effect.sync(() => tell(cause))),
          Effect.ensuring(release(exit)),
        );
      }),
    ),
  );
  return () => runtime.runPromise(Fiber.interrupt(running));
}
