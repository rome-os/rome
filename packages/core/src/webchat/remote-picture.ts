// A picture on another site, read for the dashboard, whose page may show it
// but not read its bytes. docs/domains/chats.md#comment

import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { publicAddressesOf } from "../agent/index.js";
import { sniffImageMimeType } from "../lib/image-mime.js";

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 15_000;

export interface RemotePictureOptions {
  /** Asks for `url` at one of `addresses`. Defaults to {@link getAt}. */
  get?: typeof getAt;
  /** Every address a host resolves to. Defaults to the system's resolver. */
  addressesOf?: (host: string) => Promise<string[]>;
}

/**
 * GETs `url` from one of `addresses`, whatever its host resolves to by now, so
 * the host that was checked is the one that answers.
 */
export async function getAt(
  url: string,
  addresses: string[],
  signal: AbortSignal,
): Promise<Response> {
  const entries = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (_host, options, done) =>
    options.all ? done(null, entries) : done(null, entries[0]!.address, entries[0]!.family);
  const { get } = url.toLowerCase().startsWith("https:") ? https : http;
  const message = await new Promise<http.IncomingMessage>((resolve, reject) => {
    get(
      url,
      {
        lookup,
        signal,
        // A pooled connection may have been made to an address not checked.
        agent: false,
        // Some sites answer a request that names no browser with a refusal.
        headers: {
          Accept: "image/*",
          "Accept-Encoding": "identity",
          "User-Agent": "Mozilla/5.0 (compatible; Rome)",
        },
      },
      resolve,
    )
      .on("error", reject)
      // An answer that switches protocols ends with no error.
      .on("close", () => reject(new Error("Closed without an answer")));
  });
  const { location } = message.headers;
  return new Response(Readable.toWeb(message) as ReadableStream<Uint8Array>, {
    status: message.statusCode,
    headers: location ? { location } : {},
  });
}

/**
 * The picture at `url`, or null when it is not a PNG, JPEG, GIF, WebP or AVIF
 * of at most 20 MB on a public host. Each redirect is held to the same.
 * Sends no cookies and no address of the page it is on.
 */
export async function readRemotePicture(
  url: string,
  { get = getAt, addressesOf }: RemotePictureOptions = {},
): Promise<{ data: Buffer; mimeType: string } | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let at = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const addresses = /^https?:\/\//i.test(at) && (await publicAddressesOf(at, addressesOf));
      if (!addresses) return null;
      const response = await get(at, addresses, signal);
      const next = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && next) {
        await response.body?.cancel();
        at = new URL(next, at).href;
        continue;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        return null;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      // Leaving the loop early cancels the body.
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) return null;
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      const mimeType = sniffImageMimeType(data);
      return mimeType ? { data, mimeType } : null;
    }
  } catch {
    // Unreachable, too slow, or an address that does not parse.
  }
  return null;
}
