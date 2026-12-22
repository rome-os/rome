// Where the Discord app connection's Effects meet callers outside Effect: the
// connections framework, the dashboard's routes, the shared history reader.

import type { Effect } from "effect";
import { makeFiberRuntime } from "../../actor/fibers.js";

export const discordAppRuntime = makeFiberRuntime();

/** Runs `effect` for a caller outside Effect. Stopped by `signal`, it rejects
 *  with the signal's reason. */
export function runDiscordApp<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  return discordAppRuntime
    .runPromise(effect, signal ? { signal } : undefined)
    .catch((error: unknown) => {
      throw signal?.aborted ? signal.reason : error;
    });
}
