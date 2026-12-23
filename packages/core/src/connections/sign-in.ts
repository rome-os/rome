import type { Effect } from "effect";
import type { CredentialRejected, NotTakenBack, RenewalUnavailable } from "./errors.js";
import type { Link } from "./service.js";
import type { SetupFn } from "./setup/types.js";
import type { ConnectionDescriptor, Credential, ProfileRecord } from "./types.js";

/** What the service of a kind needs to reach the other side. */
export function linkOf(
  kind: Extract<ConnectionDescriptor, { address: unknown }>,
  profile: ProfileRecord,
  credential: Credential,
): Link {
  const { address } = kind;
  return { address: typeof address === "string" ? address : address(profile), credential };
}

interface SignIn {
  connect?: SetupFn;
  renew(
    credential: Credential,
    profile: ProfileRecord,
  ): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
  disconnect?(credential: Credential, profile: ProfileRecord): Effect.Effect<void, NotTakenBack>;
}

/** How a kind's account is connected, renewed and disconnected, from its
 *  service or, for a kind that has none, from its own `auth`. Without
 *  `connect` the guardian can't connect the kind from Settings. */
export function signInOf(kind: ConnectionDescriptor): SignIn {
  if (kind.service) {
    const { service } = kind;
    return {
      connect: service.connect,
      renew: (credential, profile) => service.renew(linkOf(kind, profile, credential)),
      ...(service.disconnect
        ? {
            disconnect: (credential, profile) =>
              service.disconnect!(linkOf(kind, profile, credential)),
          }
        : {}),
    };
  }
  const { auth } = kind;
  return {
    ...(auth.setup ? { connect: auth.setup } : {}),
    renew: (credential) => auth.renew(credential),
    ...(kind.onDisconnect
      ? {
          disconnect: ({ material }, profile) => kind.onDisconnect!({ material, profile }),
        }
      : {}),
  };
}
