// Which kinds of connection this Rome lists, and which it offers for a new
// account, for the list in Settings and the `<connections>` header.

import { isEnabledOAuthProvider, isOAuthProvider } from "../connections/oauth/oauth-providers.js";
import {
  createRomeCloudOAuthStartUrl,
  romeCloudUnavailableReason,
} from "../connections/oauth/rome-cloud-oauth.js";
import type { Listing } from "../connections/listing.js";
import type { ConnectionDescriptor } from "../connections/types.js";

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
export function offersKind(
  registry: { getDescriptor(kind: string): Pick<ConnectionDescriptor, "added"> | null },
  connectionKind: string,
): boolean {
  if (WITHHELD[connectionKind] === "deprecated") return false;
  if (registry.getDescriptor(connectionKind)?.added) return false;
  return !isOAuthProvider(connectionKind) || isEnabledOAuthProvider(connectionKind);
}

/** Whether connecting a kind this Rome offers could start now. Settings lists one
 *  that could not and says why, and the header leaves it out. */
export function canStartConnecting(
  registry: { listingOf(kind: string): Pick<Listing, "needsRomeCloud"> },
  connectionKind: string,
): boolean {
  if (registry.listingOf(connectionKind).needsRomeCloud && romeCloudUnavailableReason())
    return false;
  return !isOAuthProvider(connectionKind) || createRomeCloudOAuthStartUrl(connectionKind).available;
}
