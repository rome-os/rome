// Which kinds of connection this Rome lists, and which it offers for a new
// account, for the list in Settings and the `<connections>` header.

import { isAddedService } from "../connections/added-service-id.js";
import { isEnabledOAuthProvider, isOAuthProvider } from "../connections/oauth/oauth-providers.js";
import { romeCloudUnavailableReason } from "../connections/oauth/rome-cloud-oauth.js";
import type { ServiceInfo } from "../connections/types.js";

/** Kinds Rome holds back. `deprecated`: no new account, and one already connected is listed. `unlisted`: neither list
 *  has the kind, connected or not. Vocabulary: docs/design/connections.md. */
const WITHHELD: Readonly<Record<string, "deprecated" | "unlisted">> = {
  // Rome's Discord app took its place.
  discord: "deprecated",
  agents: "unlisted",
};

export const isUnlisted = (connectionKind: string): boolean =>
  WITHHELD[connectionKind] === "unlisted";

/** Whether this Rome offers a kind for a new account: not deprecated, not
 *  one the person added by its address, and not a provider turned off here. */
export function offersKind(connectionKind: string): boolean {
  if (WITHHELD[connectionKind] === "deprecated") return false;
  if (isAddedService(connectionKind)) return false;
  return !isOAuthProvider(connectionKind) || isEnabledOAuthProvider(connectionKind);
}

/** Whether connecting a kind this Rome offers could start now. Settings lists one
 *  that could not and says why, and the header leaves it out. */
export function canStartConnecting(
  registry: { serviceOf(kind: string): Pick<ServiceInfo, "needsRomeCloud"> | null },
  connectionKind: string,
): boolean {
  return !registry.serviceOf(connectionKind)?.needsRomeCloud || !romeCloudUnavailableReason();
}
