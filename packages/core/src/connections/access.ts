import type { ServiceAdapter } from "./service-adapter.js";
import type { ConnectionDescriptor } from "./types.js";

type Access = Partial<Pick<ServiceAdapter, "requestAccess">> &
  Pick<ServiceAdapter, "renewAccess" | "revokeAccess">;

/** How access to a kind's account is requested, renewed and revoked, by its
 *  adapter or, for a kind that has none, by its own `auth`. Without
 *  `requestAccess` the guardian can't connect the kind from Settings. */
export const accessOf = ({ adapter, auth, onDisconnect }: ConnectionDescriptor): Access =>
  adapter ?? { requestAccess: auth?.setup, renewAccess: auth!.renew, revokeAccess: onDisconnect };
