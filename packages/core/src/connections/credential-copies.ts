// Copies of credentials for a tool outside Rome's process, kept in step with what the
// connections hold.

import { createLogger } from "../logger.js";
import type { ConnectionRegistry } from "./registry.js";
import type { ConnectionsRepository } from "./repository.js";
import type { ProfileRecord, SecretRecord } from "./types.js";

const log = createLogger("credential-copies");

/** An account whose credential has copies outside the store. */
export interface CopiedAccount {
  /** Absent while the account does not work. */
  material?: SecretRecord;
  profile: ProfileRecord;
}

export interface CredentialCopies {
  /** Makes the copies those of `accounts`, the one connected first leading, of which at
   *  least one works. */
  sync(accounts: readonly CopiedAccount[]): Promise<void>;
  /** Removes every copy, as none of the accounts works. */
  clear(): Promise<void>;
}

/**
 * Keeps `copies` in step with what the connections of `kinds` hold, one write at a time.
 * Call it before the registry loads, which writes them again where a restart wiped them.
 * Copies that fail to be written are cleared, so they never show an older credential. The
 * next change or boot writes them again.
 */
export function keepCopies(
  registry: Pick<ConnectionRegistry, "onCredentialsChanged">,
  saved: Pick<ConnectionsRepository, "all">,
  kinds: ReadonlySet<string>,
  copies: CredentialCopies,
): void {
  let last = Promise.resolve();
  /** The copies were removed and not written since. */
  let cleared = false;
  const bringInStep = async () => {
    try {
      const accounts = (await saved.all()).flatMap(({ connectionKind, grant }) =>
        // A broken one has no copy, and still decides which account comes first.
        kinds.has(connectionKind) && grant.state !== "unauthorized"
          ? {
              material:
                grant.state === "authorized" ? grant.credential?.material.record : undefined,
              profile: grant.profile ?? {},
            }
          : [],
      );
      if (accounts.some(({ material }) => material)) {
        cleared = false;
        await copies.sync(accounts);
      } else if (!cleared) {
        await copies.clear();
        cleared = true;
      }
    } catch (error) {
      log.warn("could not bring a credential's copies in step; clearing them", {
        error: error instanceof Error ? error.message : String(error),
      });
      await copies.clear().catch(() => {});
    }
  };
  registry.onCredentialsChanged((changed) => {
    if ([...changed].some((kind) => kinds.has(kind))) last = last.then(bringInStep);
    return last;
  });
}
