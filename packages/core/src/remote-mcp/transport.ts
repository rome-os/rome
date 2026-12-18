import { AsyncLocalStorage } from "node:async_hooks";
import { withTracingSuppressed } from "../telemetry.js";
import { lookup } from "node:dns";
import { isIP } from "node:net";
import { Agent } from "undici";
import ipaddr from "ipaddr.js";

export function publicEndpoint(url: URL) {
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
    url.hostname !== "localhost"
  );
}

const benchmarking = ipaddr.IPv4.parseCIDR("198.18.0.0/15");

export function isPublicAddress(address: string) {
  if (isIP(address) !== 4) return false;
  const ip = ipaddr.IPv4.parse(address);
  return ip.range() === "unicast" && !ip.match(benchmarking);
}

// Check the address at socket creation so a second DNS answer cannot change the destination.
const dispatcher = new Agent({
  autoSelectFamily: false,
  connect: {
    lookup(host, _options, done) {
      lookup(host, { family: 4 }, (error, address, family) => {
        if (error) return done(error, address, family);
        if (!isPublicAddress(address)) {
          return done(new Error("Private destination"), "", 4);
        }
        done(null, address, family);
      });
    },
  },
});

// The SDK passes a transport-wide signal to fetch, even for a single page.
export const operationSignal = new AsyncLocalStorage<AbortSignal>();

export async function remoteFetch(input: string | URL, init?: RequestInit) {
  if (!publicEndpoint(new URL(input))) throw new Error("Expected a public HTTPS endpoint");
  const acceptsEvents = new Headers(init?.headers)
    .get("accept")
    ?.split(",")
    .some((value) => value.trim().toLowerCase() === "text/event-stream");
  const operation = operationSignal.getStore();
  const stream = init?.method === "GET" && !operation;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 30000);
  timer.unref();
  try {
    const options: RequestInit & { dispatcher: Agent } = {
      ...init,
      dispatcher,
      redirect: "error",
      signal: AbortSignal.any([
        deadline.signal,
        ...(init?.signal ? [init.signal] : []),
        ...(operation ? [operation] : []),
      ]),
    };
    // Even the path can contain a signed credential. Suppress Undici URL attributes.
    const response = await withTracingSuppressed(() => fetch(input, options));
    // Only the negotiated notification GET can outlive the connection's
    // request timeout. POST streams have both idle and absolute bounds.
    if (
      response.ok &&
      response.body &&
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ===
        "text/event-stream"
    ) {
      if (!acceptsEvents) {
        deadline.abort();
        void response.body.cancel().catch(() => {});
        throw new Error("Unexpected MCP event stream");
      }
      if (stream) {
        clearTimeout(timer);
        return limitResponse(response, undefined, true, undefined, options.signal);
      }
      // Keep the initial header deadline, then allow at most one minute
      // of progress on the response even if the caller never cancels.
      clearTimeout(timer);
      return limitResponse(
        response,
        undefined,
        true,
        30000,
        AbortSignal.any([options.signal!, AbortSignal.timeout(60000)]),
      );
    }
    return limitResponse(response, undefined, false, undefined, options.signal);
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

// Count decompressed bytes before the SDK parses JSON or assembles events.
export function limitResponse(
  response: Response,
  limit = 2 * 1024 * 1024,
  events = false,
  idleMs?: number,
  signal?: AbortSignal | null,
): Response {
  if (!response.body) return response;
  let remaining = limit;
  let lineEmpty = true;
  let previousCR = false;
  const idle = new AbortController();
  const timer = idleMs ? setTimeout(() => idle.abort(), idleMs).unref() : undefined;
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      timer?.refresh();
      if (!events) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw new Error("MCP response too large");
      } else {
        for (const byte of chunk) {
          if (--remaining < 0) throw new Error("MCP event too large");
          if (byte === 10 && previousCR) {
            previousCR = false;
            continue;
          }
          previousCR = byte === 13;
          if (previousCR || byte === 10) {
            if (lineEmpty) remaining = limit;
            lineEmpty = true;
          } else lineEmpty = false;
        }
      }
      controller.enqueue(chunk);
    },
  });
  // pipeTo propagates failures to the readable side, including idle aborts.
  void response.body
    .pipeTo(transform.writable, {
      signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal,
    })
    .finally(() => clearTimeout(timer))
    .catch(() => {});
  const headers = new Headers(response.headers);
  // The SDK selects its parser by substring, including media type parameters.
  if (events) headers.set("content-type", "text/event-stream");
  return new Response(transform.readable, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
