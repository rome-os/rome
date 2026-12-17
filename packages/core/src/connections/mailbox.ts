// Connections' receiver for the requests a kind of connection gets through
// the instance's relay mailbox. A kind answers only for one connection at a
// time; this finds the connection that takes the request, and holds the
// request while a connection that may take it is starting or a setup that may
// make one waits for approval (design issue #3322, D15).

import { createLogger } from "../logger.js";
import { reachedAccount, sameAccount } from "./connection.js";
import { platformOf } from "./platform.js";
import { IngressUnavailable, type ConnectionRegistry } from "./registry.js";
import type { DrizzleConnectionsRepository } from "./repository-db.js";
import type { Connection, ConnectionId, MailboxDelivery } from "./types.js";

export type { MailboxDelivery } from "./types.js";

const log = createLogger("connections-mailbox");

/** What the mailbox does with a request: taken, refused for good, or sent
 *  again later. Matches the relay's own answers (relay/router.ts). */
export type MailboxAnswer = "taken" | "rejected" | "not_yet";

/** One connection's answer to a request. `not_mine` when the request is for
 *  another account of the kind, so the next connection is asked. A failure
 *  throws. */
export type IngressAnswer = MailboxAnswer | "not_mine";

/** A header of a request, whatever its case. */
export function headerOf(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** A kind's HTTP status for a request, as an ingress answer: 2xx taken, a
 *  status in `notMine` not_mine, any other 4xx rejected, and anything else a
 *  failure, so the mailbox sends the request again. */
export function ingressAnswerOfStatus(status: number, notMine: readonly number[]): IngressAnswer {
  if (status >= 200 && status < 300) return "taken";
  if (notMine.includes(status)) return "not_mine";
  if (status >= 400 && status < 500) return "rejected";
  throw new Error(`ingress failed with status ${status}`);
}

const INGRESS_ANSWERS: ReadonlySet<unknown> = new Set(["taken", "rejected", "not_yet", "not_mine"]);

/** An ingress's answer, checked: a kind whose ingress answers anything else
 *  breaks its contract, and the request fails. */
function ingressAnswerOf(value: unknown): IngressAnswer {
  if (INGRESS_ANSWERS.has(value)) return value as IngressAnswer;
  throw new Error(`ingress answered ${JSON.stringify(value)}, not an ingress answer`);
}

/** The setups of one kind waiting for approval. A platform can send an
 *  account's requests once it is approved, before the setup's grant makes the
 *  connection, so those requests are held while a setup is open. */
export class SetupHolds {
  private open = 0;

  get any(): boolean {
    return this.open > 0;
  }

  /** A hold for one setup, released once by the function it returns. */
  hold(): () => void {
    let done = false;
    this.open++;
    return () => {
      if (done) return;
      done = true;
      this.open--;
    };
  }
}

/** Whether `conn` has no ingress yet only because it is starting: its chat is
 *  unlocked and not waiting on the guardian, so it opens ingress on its own. */
function isStarting(conn: Pick<Connection, "status">): boolean {
  const chat = conn.status().chat;
  return chat.state === "unlocked" && !chat.degradation;
}

/** How Connections receives one kind's requests. */
export interface KindReceiving {
  /** The kind's setups waiting for approval, which hold its requests. */
  setups?: Pick<SetupHolds, "any">;
  /** For a kind that gives each account its own path, the connection that
   *  reaches the account with id `accountId`, or null when none does: a
   *  request with a path goes to that connection alone. A request with no
   *  path still goes to each connection of the kind, as for an account set up
   *  before it had a path. */
  holderOf?: (accountId: string) => Promise<ConnectionId | null>;
}

/** The URL an account gives its platform when its kind gives each account
 *  its own path: the kind's endpoint followed by the account's id. Joins the
 *  same way as `endpointOf` in relay/router.ts, which connections/ may not
 *  import. */
export function accountUrlOf(endpoint: string, accountId: string): string {
  return `${endpoint.replace(/\/+$/, "")}/${accountId}`;
}

/** The connection of `kind` that reaches an account, by the account the
 *  store records for each grant. A grant the boot pass left without one
 *  (grant-accounts.ts) names its account only in its profile, so those grants
 *  alone are read when the store records no connection for the account. */
export function accountHolder(
  store: Pick<DrizzleConnectionsRepository, "holderOf" | "heldWithoutAccount">,
  registry: Pick<ConnectionRegistry, "find" | "getDescriptor">,
  kind: string,
): (accountId: string) => Promise<ConnectionId | null> {
  return async (accountId) => {
    const account = { platform: platformOf(kind), accountId };
    const holder = store.holderOf(account);
    if (holder !== null) return holder;
    const descriptor = registry.getDescriptor(kind);
    if (!descriptor) return null;
    const ofKind = new Set(registry.find(kind).map((conn) => conn.id));
    for (const record of await store.heldWithoutAccount()) {
      if (!ofKind.has(record.custody)) continue;
      const reached = reachedAccount(descriptor, record);
      if (reached && sameAccount(reached, account)) return record.custody;
    }
    return null;
  };
}

/** The connections of `kind` that may take `request`. */
async function candidatesOf(
  registry: Pick<ConnectionRegistry, "find">,
  kind: string,
  request: MailboxDelivery,
  holderOf: KindReceiving["holderOf"],
): Promise<Connection[]> {
  const connections = registry.find(kind);
  const path = request.path ?? [];
  if (!holderOf || path.length === 0) return connections;
  if (path.length !== 1) return [];
  // A holder of another kind on the same platform takes nothing here.
  const holder = await holderOf(path[0]);
  return connections.filter((conn) => conn.id === holder);
}

/**
 * Hands a request to each connection of `kind` that may take it until one
 * does. Answers `not_yet` when none did and one is starting or a setup is
 * open, and null when no connection of the kind takes it or may yet. A
 * connection whose ingress fails makes the whole request fail.
 */
export async function receiveForKind(
  registry: Pick<ConnectionRegistry, "find" | "ingest" | "receive">,
  kind: string,
  request: MailboxDelivery,
  { setups, holderOf }: KindReceiving = {},
): Promise<MailboxAnswer | null> {
  let starting = false;
  const notRunning: string[] = [];
  for (const conn of await candidatesOf(registry, kind, request, holderOf)) {
    let answer: IngressAnswer;
    try {
      // A kind that reads its requests is answered by Connections; any other
      // answers through its ingress.
      answer =
        (await registry.receive(conn.id, request)) ??
        ingressAnswerOf(await registry.ingest(conn.id, request));
    } catch (error) {
      if (!(error instanceof IngressUnavailable)) throw error;
      if (isStarting(conn)) starting = true;
      else notRunning.push(conn.id);
      continue;
    }
    if (answer !== "not_mine") return answer;
  }
  if (starting || setups?.any) return "not_yet";
  if (notRunning.length > 0) {
    log.warn("mailbox request passed over connections that are not running", {
      kind,
      connectionIds: notRunning,
    });
  }
  return null;
}

/** {@link receiveForKind}, rejecting a request no connection of `kind` takes. */
export function kindReceiver(
  registry: Pick<ConnectionRegistry, "find" | "ingest" | "receive">,
  kind: string,
  receiving: KindReceiving = {},
): { receive(request: MailboxDelivery): Promise<MailboxAnswer> } {
  return {
    async receive(request) {
      const answer = await receiveForKind(registry, kind, request, receiving);
      if (answer) return answer;
      log.warn("mailbox request rejected: no connection takes it", { kind });
      return "rejected";
    },
  };
}
