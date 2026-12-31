// The contract that the readers of mail declare: the Concierge, the mail search
// and Dream. A service that keeps mail has one beside its adapter. Contract:
// docs/architecture/pull.md.

import type { Effect } from "effect";
import type { Pull, Puller } from "./pull.js";
import type { ConnectionId, Credential } from "./types.js";

export interface MailReader {
  /** Reads the mail of the account, by a stretch of time, a search or an id. Null when the
   *  person did not allow it. */
  open(account: MailAccount): Puller | null;
}

/** An account whose sign-in works. */
export interface MailAccount {
  readonly connection: ConnectionId;
  readonly credential: Credential;
  /** What the person allowed. */
  readonly scopes: readonly unknown[];
}

/** `puller` for callers outside Effect. `run` runs each request until its signal aborts. */
export function pullFrom(
  puller: Puller,
  run: <A>(request: Effect.Effect<A, Error>, signal: AbortSignal) => Promise<A>,
): Pull {
  return {
    address: (signal) => run(puller.address(), signal),
    list: ({ signal, ...ask }) => run(puller.list(ask), signal),
    read: (ids, signal, opts) => run(puller.read(ids, opts), signal),
    ...(puller.backgroundWaitMs ? { backgroundWaitMs: puller.backgroundWaitMs } : {}),
  };
}
