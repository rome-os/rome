// Picks who gets a mailbox request from its URL alone (design: issue #3322).
// An endpoint is the mailbox's URL followed by an owner's name: a kind of
// connection (`…/h/abc/slack_app`) or an app (`…/h/abc/apps/connector`). The
// segments below it are the path, which the owner chose when it gave out the
// URL. A request to the mailbox's URL with no name is routed by today's
// headers until no outside service posts there.

import { isValidAppId } from "../apps/packaging/app-id.js";
import { createLogger } from "../logger.js";
import type { DeliverFn, RelayReplayRequest } from "./drainer.js";
import { RELAY_DRAINED_HEADER, stripInternalHeaders } from "./protocol.js";

const log = createLogger("mailbox-router");

/** What a receiver says about a request. */
export type Answer = "taken" | "rejected" | "not_yet";

/** One request as the outside service posted it, below its owner's endpoint. */
export interface MailboxRequest {
  method: string;
  /** Segments below the owner's endpoint. */
  path: string[];
  query: URLSearchParams;
  /** As posted, less the `x-rome-internal-` ones. */
  headers: Record<string, string>;
  body: Uint8Array | null;
}

/** An owner's one call for its requests. A throw is a failure. */
export interface Receiver {
  receive(request: MailboxRequest, signal: AbortSignal): Promise<Answer>;
}

/** Where a request's URL points. */
export type Destination =
  | { to: "bare" }
  | { to: "owner"; owner: string; path: string[] }
  | { to: "nowhere" };

// One plain name: no encoded `/`, no `.` or `..`, nothing empty.
const PLAIN = /^[A-Za-z0-9_-]+$/;

/** Where `rawPath`, the posted path and query as the mailbox got them, points.
 *  It reads the path undecoded, so an encoded `/` stays inside one segment and
 *  is not plain. */
export function destinationOf(rawPath: string): Destination {
  const pathname = rawPath.split("?")[0] ?? "";
  const segments = pathname.split("/").slice(1);
  if (segments[0] !== "h" || !segments[1]) return { to: "nowhere" };
  const below = segments.slice(2);
  // A trailing slash adds no name.
  if (below.at(-1) === "") below.pop();
  if (below.length === 0) return { to: "bare" };
  if (below[0] === "apps") return appDestination(below.slice(1));
  if (!below.every((segment) => PLAIN.test(segment))) return { to: "nowhere" };
  return { to: "owner", owner: below[0], path: below.slice(1) };
}

/** The endpoint an owner gives an outside service: the mailbox's URL
 *  followed by the owner's name, such as `…/h/abc/slack_app`. */
export function endpointOf(depositUrl: string, owner: string): string {
  return `${depositUrl.replace(/\/+$/, "")}/${owner}`;
}

/** An app's id is one plain name, or two segments for an App Store app's
 *  scoped id, `@handle/slug`. */
function appDestination(segments: string[]): Destination {
  const first = segments[0]?.replace(/^%40/i, "@");
  const idLength = first?.startsWith("@") ? 2 : 1;
  const appId = [first, ...segments.slice(1, idLength)].join("/");
  const path = segments.slice(idLength);
  if (segments.length < idLength || !isValidAppId(appId)) return { to: "nowhere" };
  if (!path.every((segment) => PLAIN.test(segment))) return { to: "nowhere" };
  return { to: "owner", owner: `apps/${appId}`, path };
}

/** The request a receiver gets for the drained `event` bound for `path`. */
export function mailboxRequest(
  event: { method: string; path: string; headers: Record<string, string>; body: Uint8Array | null },
  path: string[],
): MailboxRequest {
  const headers = { ...event.headers };
  stripInternalHeaders(headers);
  const queryStart = event.path.indexOf("?");
  return {
    method: event.method,
    path,
    query: new URLSearchParams(queryStart >= 0 ? event.path.slice(queryStart + 1) : ""),
    headers,
    body: event.body,
  };
}

/** The anonymous call to an app's API that carries `request`, at the app's
 *  declared `route` followed by the request's path. */
export function appApiRequestOf(request: MailboxRequest, route: string[]): RelayReplayRequest {
  return {
    method: request.method,
    path: [...route, ...request.path],
    headers: { ...request.headers, [RELAY_DRAINED_HEADER]: "1" },
    query: request.query,
    body: request.body ?? undefined,
    // The sender is an outside service, never a session-bearing browser, so
    // the call is anonymous whatever identity headers it sent.
    caller: { kind: "anonymous" },
  };
}

/** Statuses that mean the handler will take the request later. */
const NOT_YET_STATUSES = new Set([408, 409, 425, 429, 503]);

/** The answer an HTTP status stands for: 2xx taken; 408, 409, 425, 429 and
 *  503 not yet; any other 4xx but 404 and 405 rejected. Anything else means
 *  nothing handled the request, a failure, so it throws. */
export function answerOfStatus(status: number): Answer {
  if (status >= 200 && status < 300) return "taken";
  if (NOT_YET_STATUSES.has(status)) return "not_yet";
  if (status >= 400 && status < 500 && status !== 404 && status !== 405) return "rejected";
  throw new Error(`answered HTTP ${status}`);
}

/** A receiver for a handler that answers an HTTP status. */
export function statusReceiver(
  handle: (request: MailboxRequest, signal: AbortSignal) => Promise<{ status: number }>,
): Receiver {
  return {
    async receive(request, signal) {
      return answerOfStatus((await handle(request, signal)).status);
    },
  };
}

export interface MailboxRoutes {
  /** Today's routing by headers, for the mailbox's URL with no name. */
  byHeaders: DeliverFn;
  /** Owners whose requests still go by headers, though they post to a name. */
  stillByHeaders: ReadonlySet<string>;
  /** The receiver of each kind of connection that has one. */
  kinds: ReadonlyMap<string, Receiver>;
  /** An installed app's receiver; null when no such app takes requests. */
  app(appId: string): Receiver | null;
}

// What the drain does with each answer: acknowledge it, or send it again
// within the drain's budget.
const STATUS_OF_ANSWER: Record<Answer, number> = { taken: 200, rejected: 400, not_yet: 503 };

/** The status the drain acts on for an answer, until Rome answers the mailbox
 *  per request. */
export function statusOfAnswer(answer: Answer): { status: number } {
  return { status: STATUS_OF_ANSWER[answer] };
}

/** Delivers each drained request to the owner its URL names. A URL that names
 *  no owner here, or a name that is not plain, is rejected. */
export function routeByUrl(routes: MailboxRoutes): DeliverFn {
  return async (drain, event, signal) => {
    const destination = destinationOf(event.path);
    if (destination.to === "bare") return routes.byHeaders(drain, event, signal);
    if (destination.to === "owner" && routes.stillByHeaders.has(destination.owner)) {
      return routes.byHeaders(drain, event, signal);
    }
    const receiver = destination.to === "owner" ? receiverOf(routes, destination.owner) : null;
    if (!receiver || destination.to !== "owner") {
      log.warn("mailbox request rejected: its URL names no owner here", {
        owner: destination.to === "owner" ? destination.owner : null,
      });
      return { status: STATUS_OF_ANSWER.rejected };
    }
    return statusOfAnswer(await receiver.receive(mailboxRequest(event, destination.path), signal));
  };
}

function receiverOf(routes: MailboxRoutes, owner: string): Receiver | null {
  if (owner.startsWith("apps/")) return routes.app(owner.slice("apps/".length));
  return routes.kinds.get(owner) ?? null;
}
