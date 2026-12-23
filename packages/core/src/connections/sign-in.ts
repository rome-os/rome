import type { Service } from "./service.js";
import type { ConnectionDescriptor } from "./types.js";

/** How a kind's account is connected, renewed and disconnected, from its
 *  service or, for a kind that has none, from its own `auth`. Without
 *  `connect` the guardian can't connect the kind from Settings. */
export function signInOf(
  kind: ConnectionDescriptor,
): Pick<Service, "renew" | "disconnect"> & Partial<Pick<Service, "connect">> {
  if (kind.service) return kind.service;
  const { auth } = kind;
  return {
    ...(auth.setup ? { connect: auth.setup } : {}),
    renew: (credential) => auth.renew(credential),
    ...(kind.onDisconnect
      ? {
          disconnect: ({ profile }, { material }) => kind.onDisconnect!({ material, profile }),
        }
      : {}),
  };
}
