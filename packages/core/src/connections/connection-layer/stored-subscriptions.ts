// Subscribing by an id that the caller makes, for the tools that did so before
// `Connections.listen`. Apps installed from outside Rome still call them. What is
// subscribed to is stored until `unsubscribe`, and nothing tells whether anyone uses it.
// lint/connection-events.ts names the files that may use this.

import type { Effect } from "effect";
import type { NoAnswer } from "../service-adapter.js";
import type { NotRun, Source } from "./connections.js";

export interface StoredSubscriptions {
  /** From now on, what happens there is published on Events, as
   *  `provider:event:<service>.<event>`, until `unsubscribe(id)`. The service has
   *  accepted it when this succeeds. When it fails, `id` is what it was before. The
   *  caller makes `id` and saves it first. The same id again is the same subscription. */
  subscribe(id: string, to: Source): Effect.Effect<void, NotRun | NoAnswer>;
  /** Ends this subscription and no other. */
  unsubscribe(id: string): Effect.Effect<void>;
}
