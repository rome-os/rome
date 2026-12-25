// Which kinds of connection this Rome offers for a new account: one rule for the
// list in Settings and the `<connections>` header.

import { isEnabledOAuthProvider, isOAuthProvider } from "./oauth/oauth-providers.js";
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
