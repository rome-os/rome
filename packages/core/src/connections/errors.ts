// Capability-to-grant-state signals. Vocabulary: docs/design/connections.md.
//
// `CredentialRejected` is the ONLY bridge from capabilities to grant state: any
// capability that gets "credential refused" from the service (401, invalid_auth,
// session logged out) surfaces this instead of a generic error. The runtime
// reacts by trying renew() once, then degrading the grant. Generic failures
// (timeouts, 500s, disconnects) must NOT use this — they're `Disconnected`,
// answered with backoff + rebuild, and never touch grant state.

import { Data } from "effect";
import type { ConnectionId } from "./types.js";

/** A connection kind that has more than one connection, with the offending connection
 *  IDs so an operator can resolve the duplicate explicitly. */
export interface DuplicateKindConnectionGroup {
  connectionKind: string;
  connectionIds: ConnectionId[];
}

/**
 * `ConnectionRegistry.connect` mints a connection kind's first Connection only. IDs are
 * included so an operator can resolve the duplicate explicitly; the registry
 * never selects, merges, or deletes one on its own.
 */
export class DuplicateKindConnectionsError extends Error {
  readonly duplicates: readonly DuplicateKindConnectionGroup[];

  constructor(duplicates: readonly DuplicateKindConnectionGroup[]) {
    const detail = duplicates
      .map(({ connectionKind, connectionIds }) => `${connectionKind}: ${connectionIds.join(", ")}`)
      .join("; ");
    super(
      `Duplicate connections of one connection kind found (${detail}). connect mints only a connection kind's first connection; remove the existing one first, or add another account of a connection kind that offers several.`,
    );
    this.name = "DuplicateKindConnectionsError";
    this.duplicates = duplicates;
  }
}

/** `ConnectionRegistry.giveGrant` grants nothing because its caller's
 *  `wanted` check, read in the grant's turn, said the grant is no longer
 *  wanted: a cancelled setup, or an inbox Rome already connected. */
export class GrantNotWanted extends Error {
  constructor() {
    super("The grant is no longer wanted.");
    this.name = "GrantNotWanted";
  }
}

/**
 * `ConnectionRegistry.giveGrant` refuses a grant whose account another
 * Connection already holds, because two Connections of one bot
 * run two transports that conflict. Where its kind holds several accounts and the
 * other Connection is of that kind, that one is fixed instead. The message reads to the guardian on a
 * failed setup, and the grant writes nothing.
 */
export class AccountAlreadyConnectedError extends Error {
  readonly connectionKind: string;
  readonly accountId: string;
  /** The Connection that already holds the account. */
  readonly connectionId: ConnectionId;

  constructor(connectionKind: string, accountId: string, connectionId: ConnectionId) {
    super(
      "This account is already connected. Connect a different account, or disconnect that one first.",
    );
    this.name = "AccountAlreadyConnectedError";
    this.connectionKind = connectionKind;
    this.accountId = accountId;
    this.connectionId = connectionId;
  }
}

/**
 * Signals a refused credential (use → auth), from a capability or from a
 * renewer whose platform refused to renew.
 */
export class CredentialRejected extends Error {
  constructor(opts?: { cause?: unknown }) {
    super("credential rejected", opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "CredentialRejected";
  }
}

/** A renewal the platform gave no answer to, which says nothing about the
 *  credential. */
export class RenewalUnavailable extends Data.TaggedError("RenewalUnavailable")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** The platform may still hold the access a disconnect was to take back.
 *  `message` says why, in words the guardian reads. */
export class NotTakenBack extends Data.TaggedError("NotTakenBack")<{
  readonly message: string;
}> {}

/**
 * Signals a terminal transport failure the builder could not recover. Never
 * touches grant state — the runtime answers with backoff + rebuild.
 */
export class Disconnected extends Error {
  constructor(cause?: unknown) {
    super("disconnected", cause !== undefined ? { cause } : undefined);
    this.name = "Disconnected";
  }
}

/** A non-secret provider failure that the App gateway may expose verbatim. */
export class ProviderOperationError extends Error {
  constructor(
    readonly reason:
      | "provider_scope_required"
      | "provider_resource_denied"
      | "provider_not_found"
      | "provider_response_too_large"
      | "provider_response_invalid"
      | "provider_unavailable",
    readonly retryable = false,
  ) {
    super(reason);
    this.name = "ProviderOperationError";
  }
}

/** A send, or another call, through one of Rome's accounts that no working
 *  connection reaches now. Nothing was sent. */
export class AccountNotConnected extends Error {
  constructor(readonly channel: string) {
    super(`No connection backs channel "${channel}"`);
    this.name = "AccountNotConnected";
  }
}

/** A sign-in that did not say whose account it is. Rome could not know that account
 *  again, so it is not connected. */
export const accountNotNamed = (service: string): Error =>
  new Error(
    `Rome could not tell which ${service} account signed in, so nothing changed. Connect it again.`,
  );
