// Where an actor's Effects meet callers outside Effect.

import type { Act, Actor } from "../types.js";
import { settled } from "./talker.js";

/** `actor` as its callers use it. `guard` runs each call to the platform and
 *  sees what it fails with. */
export function actOf(actor: Actor, guard: <A>(call: () => Promise<A>) => Promise<A>): Act {
  const { pull } = actor;
  return {
    operations: () => actor.operations(),
    invoke: (call) => guard(() => settled(actor.invoke(call))),
    ...(pull
      ? {
          pull: {
            address: (signal) => guard(() => settled(pull.address(), signal)),
            list: ({ signal, ...ask }) => guard(() => settled(pull.list(ask), signal)),
            read: (ids, signal, opts) => guard(() => settled(pull.read(ids, opts), signal)),
            ...(pull.backgroundWaitMs ? { backgroundWaitMs: pull.backgroundWaitMs } : {}),
          },
        }
      : {}),
  };
}
