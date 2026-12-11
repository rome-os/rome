// The webhook calls LINE posts to this instance's relay mailbox, picked out of
// the mailbox's drain. LINE signs each call with the secret of the account it
// is for, so a call goes to each running LINE connection until one takes it.
// A connection that is not running is logged and passed over. A call the
// connection failed to deliver is answered 500, and a call that may be for a
// connection still starting is answered 503, so the mailbox sends it again.

import { createLogger } from "../../../logger.js";
import type { ConnectionRegistry } from "../../registry.js";
import type { Connection } from "../../types.js";
import { LINE_KIND, LINE_WEBHOOK_PATH } from "./webhook.js";

const log = createLogger("line");

const SIGNATURE_HEADER = "x-line-signature";
/** A call's path under the mailbox, `/h/<mailbox>`, is whatever follows it. */
const MAILBOX_ADDRESS = /^\/h\/[^/]+(\/.*)?$/;

function headerOf(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/** Whether a drained frame is a call LINE made to the address a LINE
 *  connection set. A LINE call to any other address is left to the app that
 *  takes the mailbox's other calls. */
export function isLineFrame(frame: { headers: Record<string, string>; path: string }): boolean {
  const path = (frame.path.split("?")[0] ?? "").replace(/\/+$/, "");
  return (
    MAILBOX_ADDRESS.exec(path)?.[1] === LINE_WEBHOOK_PATH &&
    headerOf(frame.headers, SIGNATURE_HEADER) !== undefined
  );
}

/** Whether `conn` has no ingress yet only because it is starting: its chat is
 *  unlocked and not waiting on the guardian, so it opens ingress on its own. */
function isStarting(conn: Pick<Connection, "status">): boolean {
  const chat = conn.status().chat;
  return chat.state === "unlocked" && !chat.degradation;
}

/** Hands a LINE call to the connection whose account it is for, answering an
 *  HTTP status the drain acts on. 503 when none took it and one is starting.
 *  Null when no LINE connection takes it or may yet, so the call goes on to
 *  the app that takes the mailbox's other calls. */
export async function deliverLineFrame(
  registry: Pick<ConnectionRegistry, "all" | "ingest">,
  frame: { headers: Record<string, string>; body: Uint8Array | null },
): Promise<{ status: number } | null> {
  const input = {
    body: frame.body ?? new Uint8Array(0),
    signature: headerOf(frame.headers, SIGNATURE_HEADER) ?? "",
  };
  let starting = false;
  for (const conn of registry.all().filter((c) => c.connectionKind === LINE_KIND)) {
    try {
      const result = (await registry.ingest(conn.id, input)) as { status?: number } | null;
      // 401: signed with another account's secret, or for another account.
      if (result?.status === 401) continue;
      return { status: result?.status ?? 200 };
    } catch (error) {
      // No ingress: the connection is starting, or it will not start alone.
      if (isStarting(conn)) {
        starting = true;
        continue;
      }
      log.warn("line frame skipped a connection that is not running", {
        connectionId: conn.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // The drain's retries reach the connection once it has started.
  return starting ? { status: 503 } : null;
}
