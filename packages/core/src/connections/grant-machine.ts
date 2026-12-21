// What one connection's grant does with each message it gets: a pure function
// of the grant's state and the message, which answers the next state and the
// work to do around the change. It touches no store, platform or clock; the
// connection runs what it answers (registry.ts). The table it implements, with
// the reasons for each row, is actor/README.md "The grant's state machine".

import type { DrizzleTx } from "../db/index.js";
import type { Credential, SecretRecord } from "./types.js";

/** What the grant is doing. `gen` names the credential: a new grant or a
 *  renewal gives a new one, and a capability's report names the one it used.
 *  `renewedAfterRejection` says the credential came from a renewal that a
 *  rejection asked for, so a rejection of it breaks the grant. `renewing`
 *  carries `task`, the renewal running beside the mailbox. */
export type GrantStatus =
  | { tag: "unauthorized" }
  | { tag: "working"; cred: Credential; gen: number; renewedAfterRejection: boolean }
  | {
      tag: "renewing";
      cred: Credential;
      gen: number;
      renewedAfterRejection: boolean;
      because: "due" | "rejected";
      task: number;
    }
  | { tag: "broken" };

/** What a platform answered a renewal. */
export type RenewAnswer =
  | { kind: "renewed"; credential: Credential }
  | { kind: "fix" }
  | { kind: "threw"; error: unknown }
  | { kind: "unavailable"; error: unknown };

/** A command (grant, revoke, remove) answers its caller; every other message
 *  is an event, applied or dropped. */
export type GrantMessage =
  | { type: "grant"; cred: Credential; commit: () => void }
  | { type: "revoke"; inTx?: (tx: DrizzleTx) => void }
  | { type: "remove"; inTx?: (tx: DrizzleTx) => void }
  | { type: "tick"; now: Date; withinMs: number }
  | { type: "rejected"; gen: number; reason: string }
  | { type: "renewal"; task: number; answer: RenewAnswer; now: Date }
  | { type: "rotated"; gen: number; material: SecretRecord }
  | { type: "takenBack" }
  | { type: "stop" };

/** The durable change a step makes, before the state changes. */
export type GrantWrite =
  | { kind: "grant"; commit: () => void }
  | { kind: "renewed"; cred: Credential }
  | { kind: "broken"; reason: string }
  | { kind: "revoked"; inTx?: (tx: DrizzleTx) => void }
  | { kind: "removed"; inTx?: (tx: DrizzleTx) => void }
  | { kind: "material"; cred: Credential };

/** What follows the state change. `reconcile` starts, restarts or stops the
 *  capabilities to match the state; `teardown` stops them for good. */
export type GrantAfter =
  | { do: "reconcile" }
  | { do: "teardown" }
  | { do: "syncCustody" }
  | { do: "clearCustody" }
  | { do: "renew"; task: number; cred: Credential };

/** One step: write, then become `next`, then do `after`, in that order, so
 *  the state in memory is never newer than the store. A failed write leaves
 *  the state as it was. */
export interface GrantStep {
  write?: GrantWrite;
  next: GrantStatus;
  after: GrantAfter[];
}

/** The answer to a message: a step, or null when an event no longer applies
 *  and is dropped. */
export type GrantDecision = GrantStep | null;

/** The step for `message` in `status`. `fresh` is a number never used before
 *  by this connection, for a new credential or renewal. */
export function decide(status: GrantStatus, message: GrantMessage, fresh: number): GrantDecision {
  switch (message.type) {
    case "grant":
      return {
        write: { kind: "grant", commit: message.commit },
        next: { tag: "working", cred: message.cred, gen: fresh, renewedAfterRejection: false },
        after: [{ do: "reconcile" }, { do: "syncCustody" }],
      };
    case "revoke":
      // Saved even with no grant, so the caller's participant runs; custody
      // is left alone, since another kind may share it.
      if (status.tag === "unauthorized") {
        return { write: { kind: "revoked", inTx: message.inTx }, next: status, after: [] };
      }
      return {
        write: { kind: "revoked", inTx: message.inTx },
        next: { tag: "unauthorized" },
        after: [{ do: "reconcile" }, { do: "clearCustody" }],
      };
    case "remove":
      return {
        write: { kind: "removed", inTx: message.inTx },
        next: { tag: "unauthorized" },
        // Another kind may share custody artifacts (github and
        // github_app), so a grant never given leaves them alone. A broken
        // one clears them again: its first clear may have failed.
        after:
          status.tag === "unauthorized"
            ? [{ do: "teardown" }]
            : [{ do: "teardown" }, { do: "clearCustody" }],
      };
    case "tick": {
      if (status.tag !== "working" || !due(status.cred, message.now, message.withinMs)) return null;
      return renew(status, "due", fresh);
    }
    case "rejected": {
      if (status.tag !== "working" && status.tag !== "renewing") return null;
      if (message.gen !== status.gen) return null;
      // A credential a rejection already renewed has had its one renewal.
      if (status.renewedAfterRejection) {
        return breaks(`credential rejected again: ${message.reason}`);
      }
      // A renewal already running answers this rejection too.
      if (status.tag === "renewing") return { next: { ...status, because: "rejected" }, after: [] };
      return renew(status, "rejected", fresh);
    }
    case "renewal": {
      if (status.tag !== "renewing" || message.task !== status.task) return null;
      const answer = message.answer;
      switch (answer.kind) {
        case "renewed":
          return {
            write: { kind: "renewed", cred: answer.credential },
            next: {
              tag: "working",
              cred: answer.credential,
              gen: fresh,
              renewedAfterRejection: status.because === "rejected",
            },
            after: [{ do: "reconcile" }, { do: "syncCustody" }],
          };
        case "fix":
        case "threw": {
          // A renewer answers `RenewalUnavailable` when it could not ask;
          // anything else it throws is a refusal. A renewal ahead of expiry
          // can be refused with no platform asked (no refresh token), so a
          // credential no use rejected is kept until it expires.
          if (status.because === "due" && !expired(status.cred, message.now)) {
            return { next: working(status), after: [] };
          }
          const why = answer.kind === "fix" ? "answered fix" : `threw: ${errMsg(answer.error)}`;
          const what = status.because === "rejected" ? "credential rejected, and renew" : "renew";
          return breaks(`${what} ${why}`);
        }
        case "unavailable":
          // An error that may pass by itself is no state: the credential is
          // kept and a later renewal tries again.
          return { next: working(status), after: [] };
      }
      return null;
    }
    case "rotated": {
      // Material from a capability built on an older credential is dropped.
      if (!holds(status) || message.gen !== status.gen) return null;
      const cred: Credential = { material: message.material, expiresAt: status.cred.expiresAt };
      return {
        write: { kind: "material", cred },
        next: { ...status, cred },
        after: [],
      };
    }
    case "takenBack":
      // The platform no longer honours the credential, but the connection
      // was not deleted: it stays, broken, so the guardian can disconnect
      // again.
      if (status.tag === "unauthorized") return null;
      return breaks("access was taken back, but the disconnect was not saved");
    case "stop":
      return status.tag === "renewing" ? { next: working(status), after: [] } : null;
  }
}

function holds(
  status: GrantStatus,
): status is Extract<GrantStatus, { tag: "working" } | { tag: "renewing" }> {
  return status.tag === "working" || status.tag === "renewing";
}

function expired(cred: Credential, now: Date): boolean {
  return due(cred, now, 0);
}

/** The state a grant read from the store starts in: a held credential is
 *  working even when it has expired, since a use or the next renewal pass
 *  finds that out. */
export function initialStatus(
  kept: { state: "unauthorized" | "authorized" | "degraded"; credential?: Credential },
  fresh: number,
): GrantStatus {
  if (kept.state === "unauthorized") return { tag: "unauthorized" };
  if (kept.state === "degraded" || !kept.credential) return { tag: "broken" };
  return { tag: "working", cred: kept.credential, gen: fresh, renewedAfterRejection: false };
}

/** True when `cred` expires within `withinMs` of `now`, or carries an expiry
 *  that is not a valid date, which a renewal can repair. */
export function due(cred: Credential, now: Date, withinMs: number): boolean {
  if (cred.expiresAt === "never") return false;
  return !(cred.expiresAt.getTime() > now.getTime() + withinMs);
}

function renew(
  status: Extract<GrantStatus, { tag: "working" }>,
  because: "due" | "rejected",
  task: number,
): GrantStep {
  return {
    next: { ...status, tag: "renewing", because, task },
    after: [{ do: "renew", task, cred: status.cred }],
  };
}

function breaks(reason: string): GrantStep {
  return {
    write: { kind: "broken", reason },
    next: { tag: "broken" },
    after: [{ do: "reconcile" }, { do: "clearCustody" }],
  };
}

function working(
  status: Extract<GrantStatus, { tag: "renewing" }>,
): Extract<GrantStatus, { tag: "working" }> {
  return {
    tag: "working",
    cred: status.cred,
    gen: status.gen,
    renewedAfterRejection: status.renewedAfterRejection,
  };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
