// Where a talker's Effects meet callers outside Effect. The registry runs a
// talker and answers its callers through this file.

import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { createLogger } from "../../logger.js";
import { CredentialRejected, Disconnected } from "../errors.js";
import type { Message } from "../message.js";
import type { StreamFault, Talker } from "../types.js";
import { makeFiberRuntime } from "./fibers.js";

const log = createLogger("talker");
const runtime = makeFiberRuntime();

/** What a caller outside Effect gets for `T`: an Effect's result as a
 *  promise, anything else as it is. */
export type Settled<T> = T extends Effect.Effect<infer A, infer _E> ? Promise<A> : T;

/** `answer` for a caller outside Effect. An Effect starts now, and its promise
 *  rejects with the error it failed with. */
export function settled<T>(answer: T): Settled<T> {
  return (
    Effect.isEffect(answer) ? runtime.runPromise(answer as Effect.Effect<unknown, unknown>) : answer
  ) as Settled<T>;
}

/**
 * Runs `talker` until it ends or the returned stop is called. `fault` hears
 * each credential it reports rejected, and the fault it ends with. The fault is
 * told before what the talker acquired is released, so a slow release hides no
 * fault. The stop settles once all of it is released.
 */
export function runTalker(
  talker: Pick<Talker, "run">,
  deliver: (message: Message) => void,
  fault: (fault: StreamFault) => void,
): () => Promise<void> {
  const scope = Scope.makeUnsafe();
  const tell = (cause: Cause.Cause<StreamFault>) => {
    if (Cause.hasInterruptsOnly(cause)) return;
    const error = Cause.squash(cause);
    const known = error instanceof CredentialRejected || error instanceof Disconnected;
    if (!known) log.error("a talker ended with an unexpected error", { error });
    // In a later turn: the talker may end before the caller holds its stop.
    queueMicrotask(() => fault(known ? error : new Disconnected(error)));
  };
  const release = (exit: Exit.Exit<never, StreamFault>) =>
    Scope.close(scope, exit).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          log.warn("a talker did not stop cleanly", { error: String(Cause.squash(cause)) }),
        ),
      ),
    );
  const running = runtime.runFork(
    Effect.suspend(() => talker.run({ deliver, rejected: fault })).pipe(
      Scope.provide(scope),
      Effect.onExit((exit) => {
        if (Exit.isFailure(exit)) tell(exit.cause);
        return release(exit);
      }),
    ),
  );
  return () => runtime.runPromise(Fiber.interrupt(running));
}
