// The raw HTTP call a service's tool may take, and how an Actor sends it.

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
export class NotSent extends Data.TaggedError("NotSent")<{ readonly message: string }> {}

/** What `fetch` fails with before any connection to the service stands. */
const UNREACHED = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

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
      catch: (error) => new NotSent({ message: (error as Error).message }),
    });
    return yield* Effect.tryPromise({
      try: () => answerTo(request, options),
      catch: (error) => {
        const { code } = ((error as Error).cause ?? {}) as { code?: string };
        return code && UNREACHED.has(code)
          ? new NotSent({ message: `could not reach ${url.host} (${code})` })
          : new NoAnswer({ cause: error });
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
  for (const [name, value] of Object.entries(fixed ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return { url, method: call.method, headers, body };
}

async function answerTo(
  { url, ...request }: ReturnType<typeof requestOf>,
  { timeoutMs, redirect }: SendOptions,
): Promise<HttpResponse> {
  const response = await fetch(url, {
    ...request,
    redirect,
    // A call already sent finishes across a credential renewal: it may be a write.
    signal: AbortSignal.timeout(timeoutMs),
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
