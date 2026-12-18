import { AsyncLocalStorage } from "node:async_hooks";
import { withTracingSuppressed } from "../telemetry.js";
import dns from "node:dns";
import { isIP } from "node:net";
import { Agent } from "undici";
import ipaddr from "ipaddr.js";

export const exchange = new AsyncLocalStorage<{ id: unknown; finish?: () => void }>();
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
  connections: 4,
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

export async function remoteFetch(input: string | URL, init?: RequestInit) {
  if (!publicEndpoint(new URL(input))) throw new Error("Expected a public HTTPS endpoint");
  const acceptsEvents = new Headers(init?.headers).get("accept")?.includes("text/event-stream");
  // Discovery runs on demand without notification or replay streams.
  if (init?.method === "GET" && acceptsEvents) return new Response(null, { status: 405 });
  const timeout = AbortSignal.timeout(30000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const options = { ...init, dispatcher, redirect: "error" as const, signal };
  // Signed URLs may contain credentials.
  const response = await withTracingSuppressed(() => fetch(input, options));
  const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (media === "text/event-stream" && !acceptsEvents) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Unexpected MCP event stream");
  }
  return limitResponse(response, undefined, signal);
}

export function limitResponse(
  response: Response,
  remaining = 2 * 1024 * 1024,
  signal?: AbortSignal,
): Response {
  if (!response.body) return response;
  const headers = new Headers(response.headers);
  const type = headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const valid = type === "text/event-stream" || type === "application/json";
  headers.set("content-type", valid ? type : "application/octet-stream");
  let lines = 512;
  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        const active = exchange.getStore();
        if (active && type === "text/event-stream") active.finish = () => c.terminate();
      },
      transform(chunk, controller) {
        remaining -= chunk.byteLength;
        if (remaining < 0) throw new Error("MCP response too large");
        if (type === "text/event-stream")
          for (const b of chunk)
            if ((b === 10 || b === 13) && --lines < 0) throw new Error("Too many MCP event lines");
        controller.enqueue(chunk);
      },
    }),
    { signal },
  );
  const limited = new Response(stream, { status: response.status, headers });
  const json = limited.json.bind(limited);
  limited.json = async () => {
    const data = await json();
    if (Array.isArray(data) && data.length > 16) throw new Error("MCP batch too large");
    return data;
  };
  return limited;
}
