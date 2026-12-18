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

export async function remoteFetch(input: string | URL, init?: RequestInit) {
  if (!publicEndpoint(new URL(input))) throw new Error("Expected a public HTTPS endpoint");
  const stream =
    init?.method === "GET" &&
    new Headers(init.headers).get("accept")?.includes("text/event-stream");
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 30000);
  timer.unref();
  try {
    const options: RequestInit & { dispatcher: Agent } = {
      ...init,
      dispatcher,
      redirect: "error",
      signal: init?.signal ? AbortSignal.any([deadline.signal, init.signal]) : deadline.signal,
    };
    // Even the path can contain a signed credential. Suppress Undici URL attributes.
    const response = await withTracingSuppressed(() => fetch(input, options));
    // The SDK sets the total deadline for streamed calls. Bound idle
    // time between chunks, allowing progress to keep a POST alive.
    // OAuth and ordinary JSON requests retain the hard deadline.
    if (
      response.ok &&
      response.body &&
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ===
        "text/event-stream"
    ) {
      clearTimeout(timer);
      if (stream) return limitResponse(response, undefined, true);
      return limitResponse(response, undefined, false, 30000);
    }
    return limitResponse(response);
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
    .pipeTo(transform.writable, { signal: idle.signal })
    .finally(() => clearTimeout(timer))
    .catch(() => {});
  return new Response(transform.readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
