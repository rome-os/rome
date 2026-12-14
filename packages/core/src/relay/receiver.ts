// What a part of Rome implements to get the requests outside services post to
// this Rome's relay mailbox (docs/design/mailbox.md).

/** The part of Rome an endpoint belongs to. Its name in the URL is derived
 *  from it: `…/<kind>` or `…/apps/<app id>`. */
export type Owner = { readonly kind: string } | { readonly app: string };

/** One HTTP request an outside service posted, as it posted it. */
export interface MailboxRequest {
  /** The same on every hand-over of this request. */
  readonly id: string;
  /** The segments below the owner's endpoint. Anyone can post to any path, so
   *  a receiver checks that the signed body agrees with it. */
  readonly path: readonly string[];
  readonly method: string;
  readonly query: URLSearchParams;
  /** As the outside service sent them, less any `x-rome-internal-` header. */
  readonly headers: Headers;
  readonly body: Uint8Array;
  /** When the mailbox got it, which can be hours ago. */
  readonly receivedAt: Date;
}

/**
 * - `taken`: the receiver has it.
 * - `rejected`: the receiver will never take it, as for a wrong signature.
 * - `not_yet`: the receiver will take it later, as while its connection
 *   starts. Answered only for a request whose signature the receiver checked.
 * A throw is a failure, and five drop the request.
 */
export type Answer = "taken" | "rejected" | "not_yet";

export interface Receiver {
  /** Called at least once per request, and one request at a time per path.
   *  `signal` aborts after 30 seconds, and the receiver stops and throws. */
  receive(request: MailboxRequest, signal: AbortSignal): Promise<Answer>;
}

/** Why a request left without its receiver taking it. */
export type DropReason = "rejected" | "no_receiver" | "failed" | "expired" | "overflow";

export function ownerKey(owner: Owner): string {
  return "kind" in owner ? `kind:${owner.kind}` : `app:${owner.app}`;
}

export function ownerOfKey(key: string): Owner {
  return key.startsWith("app:") ? { app: key.slice(4) } : { kind: key.slice(5) };
}
