// Guarded HTTPS transport for remote MCP servers.
// Contract: docs/design/connections.md (items 11-12).

import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns";
import { isIP } from "node:net";
import { Agent } from "undici";
import { withTracingSuppressed } from "../../telemetry.js";

export type ExchangeState = {
  id: string | number | undefined;
  answered: boolean;
  prevalidated: number;
  finish?: () => void;
};

/** Per-send exchange context so streaming replies match one JSON-RPC request id. */
export const activeExchange = new AsyncLocalStorage<ExchangeState>();

const HEADER_TIMEOUT_MS = 15_000;
const IDLE_CHUNK_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_EVENT_LINES = 512;
const MAX_BATCH_MESSAGES = 16;

// RFC 6890 non-global-unicast IPv4 blocks: [network, prefixLength].
const RESERVED_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8],
  [0x0a000000, 8],
  [0x64400000, 10],
  [0x7f000000, 8],
  [0xa9fe0000, 16],
  [0xac100000, 12],
  [0xc0000000, 24],
  [0xc0000200, 24],
  [0xc0586300, 24],
  [0xc0a80000, 16],
  [0xc6120000, 15],
  [0xc6336400, 24],
  [0xcb007100, 24],
  [0xe0000000, 4],
  [0xf0000000, 4],
];

export function isPublicHttpsEndpoint(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    host !== "" &&
    host !== "localhost" &&
    !host.endsWith(".localhost") &&
    isIP(host) === 0
  );
}

export function isPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const value = address.split(".").reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
  return RESERVED_IPV4.every(
    ([base, prefix]) => (value & ((0xffffffff << (32 - prefix)) >>> 0)) >>> 0 !== base,
  );
}

// Check DNS at socket creation so DNS rebinding cannot redirect to a private host.
const publicDispatcher = new Agent({
  connections: 4,
  autoSelectFamily: false,
  connect: {
    lookup(host, _options, done) {
      dns.lookup(host, { family: 4 }, (error, address, family) => {
        if (error) return done(error, address, family);
        if (!isPublicIpv4(address)) return done(new Error("Non-public MCP destination"), "", 4);
        done(null, address, family);
      });
    },
  },
});

const mediaType = (headers: Headers) =>
  headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";

export type BoundResponseOptions = {
  maxBytes?: number;
  maxLines?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
};

/** Normalizes media type and bounds response bytes, SSE lines, and idle gaps between chunks. */
export function boundMcpResponse(response: Response, options: BoundResponseOptions = {}): Response {
  if (!response.body) return response;
  const headers = new Headers(response.headers);
  const type = mediaType(headers);
  const isEvents = type === "text/event-stream";
  headers.set(
    "content-type",
    type === "application/json" || isEvents ? type : "application/octet-stream",
  );

  let remainingBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  let remainingLines = options.maxLines ?? MAX_EVENT_LINES;
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_CHUNK_TIMEOUT_MS;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdle = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdle = (controller: TransformStreamDefaultController<Uint8Array>) => {
    clearIdle();
    idleTimer = setTimeout(
      () => controller.error(new Error("MCP response stream timed out")),
      idleTimeoutMs,
    );
    idleTimer.unref?.();
  };

  const stream = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        options.signal?.addEventListener("abort", clearIdle, { once: true });
        armIdle(controller);
        const current = activeExchange.getStore();
        if (current && isEvents)
          current.finish = () => {
            options.signal?.removeEventListener("abort", clearIdle);
            clearIdle();
            controller.terminate();
          };
      },
      transform(chunk, controller) {
        armIdle(controller);
        remainingBytes -= chunk.byteLength;
        if (remainingBytes < 0) {
          clearIdle();
          throw new Error("MCP response too large");
        }
        if (isEvents) {
          for (const byte of chunk) {
            if ((byte === 10 || byte === 13) && --remainingLines < 0) {
              clearIdle();
              throw new Error("Too many MCP event lines");
            }
          }
        }
        controller.enqueue(chunk);
      },
      flush() {
        options.signal?.removeEventListener("abort", clearIdle);
        clearIdle();
      },
    }),
    options.signal ? { signal: options.signal } : undefined,
  );

  const bounded = new Response(stream, { status: response.status, headers });
  const parseJson = bounded.json.bind(bounded);
  bounded.json = async () => {
    const data = await parseJson();
    if (Array.isArray(data) && data.length > MAX_BATCH_MESSAGES)
      throw new Error("MCP batch too large");
    return data;
  };
  return bounded;
}

/** Fetches a public HTTPS MCP endpoint with tracing suppressed and a header-only timeout. */
export async function remoteMcpFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  if (!isPublicHttpsEndpoint(new URL(String(input))))
    throw new Error("Expected a public HTTPS MCP endpoint");
  const acceptsEvents =
    new Headers(init?.headers).get("accept")?.includes("text/event-stream") ?? false;
  // Decline standalone GET event streams so discovery never holds an open notification socket.
  if (init?.method === "GET" && acceptsEvents) return new Response(null, { status: 405 });

  const headerAbort = new AbortController();
  const headerTimer = setTimeout(
    () => headerAbort.abort(new Error("MCP response headers timed out")),
    HEADER_TIMEOUT_MS,
  );
  headerTimer.unref?.();
  const fetchSignal = init?.signal
    ? AbortSignal.any([init.signal, headerAbort.signal])
    : headerAbort.signal;

  const fetchOptions = {
    ...init,
    dispatcher: publicDispatcher,
    redirect: "error" as const,
    signal: fetchSignal,
  };
  let response: Response;
  try {
    response = await withTracingSuppressed(() => fetch(input, fetchOptions));
  } finally {
    clearTimeout(headerTimer);
  }

  if (mediaType(response.headers) === "text/event-stream" && !acceptsEvents) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Unexpected MCP event stream");
  }
  return boundMcpResponse(response, { signal: init?.signal ?? undefined });
}
