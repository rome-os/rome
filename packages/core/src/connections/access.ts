import type { Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { SetupFn } from "./setup/types.js";
import type { Account, ConnectionDescriptor, Credential } from "./types.js";

/** Where the service of a connection to `account` is reached. */
export function addressOf(
  { address }: Extract<ConnectionDescriptor, { address: unknown }>,
  account: Account | undefined,
): string {
  return typeof address === "string" ? address : address(account);
}

interface Access {
  requestAccess?: SetupFn;
  renewAccess(
    credential: Credential,
    account: Account | undefined,
  ): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  revokeAccess?(
    credential: Credential,
    account: Account | undefined,
  ): Effect.Effect<void, NotTakenBack>;
}

/** How access to a kind's account is requested, renewed and revoked, by its
 *  adapter or, for a kind that has none, by its own `auth`. Without
 *  `requestAccess` the guardian can't connect the kind from Settings. */
export function accessOf(kind: ConnectionDescriptor): Access {
  if (kind.adapter) {
    const { adapter } = kind;
    return {
      requestAccess: adapter.requestAccess,
      renewAccess: (credential, account) =>
        adapter.renewAccess(addressOf(kind, account), credential),
      ...(adapter.revokeAccess
        ? {
            revokeAccess: (credential, account) =>
              adapter.revokeAccess!(addressOf(kind, account), credential),
          }
        : {}),
    };
  }
  const { auth } = kind;
  return {
    ...(auth.setup ? { requestAccess: auth.setup } : {}),
    renewAccess: (credential) => auth.renew(credential),
    ...(kind.onDisconnect
      ? {
          revokeAccess: ({ material }) => kind.onDisconnect!({ material }),
        }
      : {}),
  };
}
