import type { Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { SetupFn } from "./setup/types.js";
import type { ConnectionDescriptor, Credential, ProfileRecord } from "./types.js";

/** Where the service of a connection with `profile` is reached. */
export function addressOf(
  { address }: Extract<ConnectionDescriptor, { address: unknown }>,
  profile: ProfileRecord,
): string {
  return typeof address === "string" ? address : address(profile);
}

interface Access {
  requestAccess?: SetupFn;
  renewAccess(
    credential: Credential,
    profile: ProfileRecord,
  ): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  revokeAccess?(credential: Credential, profile: ProfileRecord): Effect.Effect<void, NotTakenBack>;
}

/** How access to a kind's account is requested, renewed and revoked, by its
 *  adapter or, for a kind that has none, by its own `auth`. Without
 *  `requestAccess` the guardian can't connect the kind from Settings. */
export function accessOf(kind: ConnectionDescriptor): Access {
  if (kind.adapter) {
    const { adapter } = kind;
    return {
      requestAccess: adapter.requestAccess,
      renewAccess: (credential, profile) =>
        adapter.renewAccess(addressOf(kind, profile), credential),
      ...(adapter.revokeAccess
        ? {
            revokeAccess: (credential, profile) =>
              adapter.revokeAccess!(addressOf(kind, profile), credential),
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
          revokeAccess: ({ material }, profile) => kind.onDisconnect!({ material, profile }),
        }
      : {}),
  };
}
