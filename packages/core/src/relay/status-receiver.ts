// Receivers for the handlers that answer an HTTP status, as every handler of
// a mailbox request did before receivers existed.

import type { Answer, MailboxRequest, Receiver } from "./receiver.js";

/** Statuses that mean the handler will take the request later. */
const NOT_YET = new Set([408, 409, 425, 429, 503]);

/** The answer an HTTP status stands for. A 3xx, 404, 405 or 5xx is a failure,
 *  which throws, since nothing handled the request. */
export function answerOfStatus(status: number): Answer {
  if (status >= 200 && status < 300) return "taken";
  if (NOT_YET.has(status)) return "not_yet";
  if (status >= 400 && status < 500 && status !== 404 && status !== 405) return "rejected";
  throw new Error(`answered HTTP ${status}`);
}

export function statusReceiver(
  handle: (request: MailboxRequest, signal: AbortSignal) => Promise<{ status: number }>,
): Receiver {
  return {
    async receive(request, signal) {
      return answerOfStatus((await handle(request, signal)).status);
    },
  };
}
