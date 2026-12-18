import { AsyncLocalStorage } from "node:async_hooks";
import { withTracingSuppressed } from "../telemetry.js";
import dns from "node:dns";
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
      dns.lookup(host, { family: 4 }, (error, address, family) => {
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
export const operationSignal = new AsyncLocalStorage<{
  signal: AbortSignal;
  finish?: () => void;
}>();

export async function remoteFetch(input: string | URL, init?: RequestInit) {
  if (!publicEndpoint(new URL(input))) throw new Error("Expected a public HTTPS endpoint");
  const acceptsEvents = new Headers(init?.headers)
    .get("accept")
    ?.split(",")
    .some((value) => value.trim().toLowerCase() === "text/event-stream");
  const operation = operationSignal.getStore();
  // The SDK reconnects even after a size violation. This client discovers
  // tools on demand and never subscribes to notifications or replays.
  if (init?.method === "GET" && acceptsEvents) return new Response(null, { status: 405 });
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
        ...(operation ? [operation.signal] : []),
      ]),
    };
    // Even the path can contain a signed credential. Suppress Undici URL attributes.
    const response = await withTracingSuppressed(() => fetch(input, options));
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

  const idle = new AbortController();
  const timer = idleMs ? setTimeout(() => idle.abort(), idleMs).unref() : undefined;
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      const operation = operationSignal.getStore();
      // End the SDK reader normally before cancelling an upstream stream
      // that stayed open after returning its result.
      if (events && operation) operation.finish = () => controller.terminate();
    },
    transform(chunk, controller) {
      timer?.refresh();
      remaining -= chunk.byteLength;
      if (remaining < 0) throw new Error("MCP response too large");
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
