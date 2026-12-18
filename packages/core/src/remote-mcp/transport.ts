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

// Check the address at socket creation so a second DNS answer cannot change the destination.
const dispatcher = new Agent({
  autoSelectFamily: false,
  connect: {
    lookup(host, _options, done) {
      lookup(host, { family: 4 }, (error, address, family) => {
        if (error) return done(error, address, family);
        if (ipaddr.parse(address).range() !== "unicast") {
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
    // Only the standalone notifications stream can outlive the request
    // deadline. Its lifetime is still bounded by disconnect.
    if (
      stream &&
      response.ok &&
      response.headers.get("content-type")?.split(";")[0].trim() === "text/event-stream"
    ) {
      clearTimeout(timer);
      return limitResponse(response, undefined, true);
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
): Response {
  if (!response.body) return response;
  let remaining = limit;
  let lineEmpty = true;
  let previousCR = false;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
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
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
