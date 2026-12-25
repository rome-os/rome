// Which kinds of connection this Rome offers for a new account, for the list in
// Settings and the `<connections>` header.

import { isEnabledOAuthProvider, isOAuthProvider } from "./oauth/oauth-providers.js";
import {
  createRomeCloudOAuthStartUrl,
  romeCloudUnavailableReason,
} from "./oauth/rome-cloud-oauth.js";
import type { ConnectionDescriptor } from "./types.js";

/** Whether this Rome offers a kind for a new account: not deprecated, not
 *  one the person added by its address, and not a provider turned off here. */
export function offersKind(
  registry: {
    getDescriptor(kind: string): Pick<ConnectionDescriptor, "deprecated" | "added"> | null;
  },
  connectionKind: string,
): boolean {
  const descriptor = registry.getDescriptor(connectionKind);
  if (descriptor?.deprecated || descriptor?.added) return false;
  return !isOAuthProvider(connectionKind) || isEnabledOAuthProvider(connectionKind);
}

/** Whether connecting a kind this Rome offers could start now. Settings lists one
 *  that could not and says why, and the header leaves it out. */
export function canStartConnecting(
  registry: {
    getDescriptor(kind: string): Pick<ConnectionDescriptor, "needsRomeCloud"> | null;
  },
  connectionKind: string,
): boolean {
  if (registry.getDescriptor(connectionKind)?.needsRomeCloud && romeCloudUnavailableReason())
    return false;
  return !isOAuthProvider(connectionKind) || createRomeCloudOAuthStartUrl(connectionKind).available;
}
