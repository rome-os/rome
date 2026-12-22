// Where the Slack app connection's Effects meet callers outside Effect: the
// connections framework's setup steps, the dashboard's routes.

import type { Effect } from "effect";
import { makeFiberRuntime } from "../../actor/fibers.js";

const runtime = makeFiberRuntime();

/** Runs `effect` for a caller outside Effect. Stopped by `signal`, it rejects
 *  with the signal's reason. */
export function runSlackEffect<A, E>(
  effect: Effect.Effect<A, E>,
  signal?: AbortSignal,
): Promise<A> {
  return runtime.runPromise(effect, signal ? { signal } : undefined).catch((error: unknown) => {
    throw signal?.aborted ? signal.reason : error;
  });
}
