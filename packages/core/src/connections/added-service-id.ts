// The id of a service the person added by its address, which is also its
// connection kind. Vocabulary: docs/design/connections.md.

import { createHash } from "node:crypto";

/** The id for the address `url`. A `turn` above 1 gives another, for when a
 *  service at another address holds the first. */
export function addedServiceId(url: URL, turn: number): string {
  const digest = createHash("sha256")
    .update(turn === 1 ? url.href : `${url.href}#${turn}`)
    .digest("hex");
  const host = url.hostname.replace(/[^a-z0-9.-]/g, "");
  return `${host}_${BigInt(`0x${digest}`).toString(36).slice(0, 6)}`;
}

/** Whether a kind of connection is a service the person added by its address. */
export const isAddedService = (connectionKind: string): boolean =>
  hostOfAddedServiceId(connectionKind) !== undefined;

/** The host in the id of an added service, connected or not, or undefined for
 *  any other id, which has no dot. A host without one is known only when it is
 *  this computer: "localhost", or "1" for `[::1]`. */
export function hostOfAddedServiceId(id: string): string | undefined {
  return /^(localhost|1|[a-z0-9-]+\.[a-z0-9.-]+)_[0-9a-z]{6}$/.exec(id)?.[1];
}
