import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { ROME_CREDITS_PROXY_PATH, ROME_CREDITS_PROXY_SECRET } from "./rome-credits-proxy.js";
import { shrinkRequestImages } from "./shrink-image.js";
import { cloudBearer } from "../../../../instance/instance-identity.js";
import { getRomeCloudOrigin } from "../../../../instance/rome-cloud-origin.js";
import { isLoopbackInternalApiHost } from "../../../../lib/loopback-host.js";

// Headers that describe the Codex-to-core hop or carry a credential.
const DROP_REQUEST_HEADERS = new Set([
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "accept-encoding",
]);
// Fetch has already decoded the body, so its encoding headers no longer describe it.
const DROP_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

function hasProxySecret(authorization: string | undefined): boolean {
  const presented = Buffer.from(authorization ?? "");
  const expected = Buffer.from(`Bearer ${ROME_CREDITS_PROXY_SECRET}`);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Forwards Codex's inference requests to Rome Cloud's `/v1/*` with the
 * instance's Rome Cloud bearer, so Codex never holds that credential. Lives
 * outside `/api`, which Caddy proxies, and refuses to register on a listener
 * that is not loopback. A Responses request goes with its large images
 * shrunk, so a thread that holds full-size pictures stays under Rome Cloud's
 * size limit. The status, headers and body, including server-sent event
 * streams, return as Rome Cloud sent them.
 */
export function romeCreditsProxyRoutes(
  internalApiHost: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Hono {
  if (!isLoopbackInternalApiHost(internalApiHost)) {
    throw new Error("The Rome credits proxy requires the internal API server to bind to loopback");
  }
  const app = new Hono();

  app.all(`${ROME_CREDITS_PROXY_PATH}/*`, async (c) => {
    if (!hasProxySecret(c.req.header("authorization")))
      return c.json({ error: "unauthorized" }, 401);
    const origin = getRomeCloudOrigin();
    if (!origin || !(await cloudBearer())) return c.json({ error: "not_linked" }, 503);

    // Only the inference gateway is reachable, whatever the path holds.
    const incoming = new URL(c.req.url);
    const target = new URL(origin);
    target.pathname = incoming.pathname.replace(/^\/_internal\/rome-credits/, "");
    target.search = incoming.search;
    if (!target.pathname.startsWith("/v1/")) return c.json({ error: "not_found" }, 404);

    const headers = new Headers();
    for (const [name, value] of c.req.raw.headers) {
      if (!DROP_REQUEST_HEADERS.has(name)) headers.set(name, value);
    }
    const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
    let upstream: Response;
    try {
      let body: ArrayBuffer | string | undefined;
      if (hasBody) {
        body = await c.req.arrayBuffer();
        if (target.pathname.startsWith("/v1/responses"))
          body = (await shrinkRequestImages(body)) ?? body;
      }
      // Shrinking can take longer than the bearer has left, so it is read last.
      const bearer = await cloudBearer();
      if (!bearer) return c.json({ error: "not_linked" }, 503);
      headers.set("authorization", `Bearer ${bearer}`);
      upstream = await fetchImpl(target, {
        method: c.req.method,
        headers,
        body,
        redirect: "manual",
        signal: c.req.raw.signal,
      });
    } catch {
      return c.json({ error: "rome_cloud_unreachable" }, 502);
    }
    const responseHeaders = new Headers();
    for (const [name, value] of upstream.headers) {
      if (!DROP_RESPONSE_HEADERS.has(name)) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
  });

  return app;
}
