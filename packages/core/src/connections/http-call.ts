// The raw HTTP call a service's tool may take, and how an Actor sends it.

import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import { Data, Effect } from "effect";
import { z } from "zod";
import { NoAnswer } from "./service.js";

export const httpCallSchema = z
  .object({
    path: z.string(),
    method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"]),
    /** The service's own API host when absent. */
    host: z.string().optional(),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    body: z.unknown().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type HttpCall = z.infer<typeof httpCallSchema>;

export interface HttpResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

export interface SendOptions {
  /** A caller's header replaces one of these. */
  defaults: Record<string, string>;
  /** Set after the caller's headers, or removed when null, so that no caller can change it. */
  fixed?: Record<string, string | null>;
  timeoutMs: number;
  redirect?: RequestRedirect;
}

/** A call that never reached the service, so nothing happened there. */
export class NotSent extends Data.TaggedError("NotSent")<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** How far a `fetch` came. Node says so as it happens; an error alone does not,
 *  since a connection cut before the request went out fails like one cut after. */
interface Progress {
  made?: boolean;
  /** Set before the first byte of the request is written, and for good: a
   *  redirect sends another. */
  sent?: boolean;
}
const progress = new AsyncLocalStorage<Progress>();
const progressOf = new WeakMap<object, Progress>();
subscribe("undici:request:create", (message) => {
  const { request } = message as { request: object };
  const current = progress.getStore();
  if (!current) return;
  current.made = true;
  progressOf.set(request, current);
});
subscribe("undici:client:sendHeaders", (message) => {
  const current = progressOf.get((message as { request: object }).request);
  if (current) current.sent = true;
});

/** What `fetch` fails with before it sends a request: it could not connect, did
 *  not trust the service's certificate, or refused to build the request. */
const NEVER_SENT = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_INVALID_ARG",
  "UND_ERR_NOT_SUPPORTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_CHAIN_TOO_LONG",
  "INVALID_CA",
  "INVALID_PURPOSE",
]);
/** OpenSSL's reasons for a handshake that did not finish. Their codes differ in
 *  what comes before the reason from one version to the next. */
const NO_HANDSHAKE =
  /^ERR_SSL_.*(WRONG_VERSION_NUMBER|HANDSHAKE_FAILURE|PROTOCOL_VERSION|UNSUPPORTED_PROTOCOL|UNRECOGNIZED_NAME)$/;
/** Node's words when the connection closes during the handshake. Its code,
 *  `ECONNRESET`, is also that of a connection cut after the request was sent. */
const CLOSED_IN_HANDSHAKE = "before secure TLS connection was established";

/** Why a failed request never left, from the error or what caused it, or null
 *  when the service may have received it. */
export function neverSent(error: unknown): string | null {
  // Each address of a host that was tried.
  if (error instanceof AggregateError && error.errors.length > 0) {
    const all = error.errors.map(neverSent);
    return all.every((why) => why !== null) ? all.join(", ") : null;
  }
  if (!(error instanceof Error)) return null;
  const { code, syscall } = error as { code?: unknown; syscall?: unknown };
  const before =
    syscall === "connect" ||
    syscall === "getaddrinfo" ||
    (typeof code === "string" && (NEVER_SENT.has(code) || NO_HANDSHAKE.test(code))) ||
    error.message.includes(CLOSED_IN_HANDSHAKE);
  return before ? `${error.message}${code ? ` (${code})` : ""}` : neverSent(error.cause);
}

/** The words of what lies deepest: `fetch` itself only says that it failed. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.cause instanceof Error) return reasonOf(error.cause);
  if (error instanceof AggregateError && error.errors.length > 0)
    return error.errors.map(reasonOf).join(", ");
  const { code } = error as { code?: unknown };
  return typeof code === "string" ? `${error.message} (${code})` : error.message;
}

/** Send `call` to `url` and read the whole answer, whatever its status. The
 *  caller has checked that the credential in the headers may go to that host. */
export function exchange(
  url: URL,
  call: HttpCall,
  options: SendOptions,
): Effect.Effect<HttpResponse, NotSent | NoAnswer> {
  return Effect.gen(function* () {
    const request = yield* Effect.try({
      try: () => requestOf(url, call, options),
      catch: (cause) => new NotSent({ message: (cause as Error).message, cause }),
    });
    const reached: Progress = {};
    return yield* Effect.tryPromise({
      try: (interrupted) => progress.run(reached, () => answerTo(request, options, interrupted)),
      catch: (cause) => {
        const why = reached.sent ? null : reached.made ? reasonOf(cause) : neverSent(cause);
        return why
          ? new NotSent({ message: `could not reach ${url.host}: ${why}`, cause })
          : new NoAnswer({ cause });
      },
    });
  });
}

/** {@link exchange} for a caller outside Effect. */
export async function sendHttpCall(
  url: URL,
  call: HttpCall,
  options: SendOptions,
): Promise<HttpResponse> {
  return answerTo(requestOf(url, call, options), options);
}

function requestOf(target: URL, call: HttpCall, { defaults, fixed }: SendOptions) {
  const url = new URL(target);
  for (const [name, value] of Object.entries(call.query ?? {})) {
    url.searchParams.set(name, String(value));
  }
  const headers = new Headers(defaults);
  let body: string | undefined;
  if (call.body !== undefined && call.method !== "GET" && call.method !== "HEAD") {
    if (typeof call.body === "string") body = call.body;
    else {
      body = JSON.stringify(call.body);
      headers.set("Content-Type", "application/json");
    }
  }
  for (const [name, value] of Object.entries(call.headers ?? {})) headers.set(name, value);
  // Counted from the body that is sent. A wrong count from the caller would
  // leave the request unsent or hanging.
  headers.delete("Content-Length");
  for (const [name, value] of Object.entries(fixed ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return { url, method: call.method, headers, body };
}

async function answerTo(
  { url, ...request }: ReturnType<typeof requestOf>,
  { timeoutMs, redirect }: SendOptions,
  interrupted?: AbortSignal,
): Promise<HttpResponse> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const reads = request.method === "GET" || request.method === "HEAD";
  const response = await fetch(url, {
    ...request,
    redirect,
    // An interrupt, such as a renewed credential, ends a read. Any other call may
    // be a write, so once sent it finishes.
    signal: reads && interrupted ? AbortSignal.any([interrupted, timeout]) : timeout,
  });
  const text = await response.text();
  let data: unknown = text;
  if (text && (response.headers.get("content-type") ?? "").includes("application/json")) {
    try {
      data = JSON.parse(text);
    } catch {
      // A body that isn't the JSON it claims to be goes back as text.
    }
  }
  return {
    status: response.status,
    data,
    headers: Object.fromEntries(response.headers.entries()),
  };
}
