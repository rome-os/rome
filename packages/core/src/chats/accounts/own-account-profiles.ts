// What the platform said about Rome's own account when the guardian connected
// or fixed it, kept in the account profile cache
// (docs/domains/chats.md#account-profile). The grant's account goes with its
// connection, and the cache is what still names the account after a
// disconnect.

import type { DrizzleDb, DrizzleTx } from "../../db/index.js";
import type {
  AccountProfile,
  AccountProfilesRepository,
} from "../../db/repositories/account-profiles.js";
import type { GrantValue } from "../../connections/grant.js";
import type { StoredConnection } from "../../connections/repository.js";
import type { Account } from "../../connections/types.js";
import { createLogger } from "../../logger.js";

const log = createLogger("account-profiles");

/** The account profile of `account`, or null when the sign-in gave no name,
 *  handle or avatar. */
function profileOf({ displayName, handle, avatarUrl }: Account): AccountProfile | null {
  if (!displayName && !handle && !avatarUrl) return null;
  return {
    displayName: displayName ?? null,
    handle: handle ?? null,
    avatarUrl: avatarUrl ?? null,
  };
}

/** Copy the name a grant reports for the account it reaches into the account
 *  profile cache, in the grant's transaction. Never throws. */
export function rememberOwnAccountProfile(
  repo: Pick<AccountProfilesRepository, "fromConnection" | "fillFromConnection">,
  exec: DrizzleDb | DrizzleTx,
  { account, reaches }: Pick<GrantValue, "account" | "reaches">,
  opts: { onlyIfMissing?: boolean } = {},
): void {
  if (!account || !reaches) return;
  const profile = profileOf(account);
  if (!profile) return;
  const write = opts.onlyIfMissing ? repo.fillFromConnection : repo.fromConnection;
  try {
    write.call(repo, exec, { platform: reaches.platform, id: reaches.accountId }, profile);
  } catch (err) {
    log.warn("could not keep a connected account's name in the account profile cache", {
      platform: reaches.platform,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Copy every held grant's account name into the cache where it holds none,
 *  once at boot, so the accounts connected before the cache learned from
 *  grants keep their name after a disconnect, and a dropped cache is rebuilt.
 *  A name the cache learned since the grant was given is newer, so it stays. */
export function backfillOwnAccountProfiles(
  repo: Pick<AccountProfilesRepository, "fromConnection" | "fillFromConnection">,
  db: DrizzleDb,
  connections: StoredConnection[],
): void {
  for (const connection of connections) {
    rememberOwnAccountProfile(repo, db, connection.grant, { onlyIfMissing: true });
  }
}
