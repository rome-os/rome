import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono } from "hono";
import { thumbnailResponse, thumbnailWidthFor } from "../../assets/thumbnail-response.js";
import { type ImageThumbnails, imageThumbnails } from "../../assets/thumbnails.js";
import {
  createStreamResponse,
  describeFile,
  parseRangeHeader,
} from "../../lib/file-browser-server.js";
import { getAssetsDir } from "../../paths.js";

const ASSET_NAME = /^([0-9a-f]{32})\.([a-z0-9]{1,8})$/;

// Only these kinds open in the browser, as on the outputs content route. The
// route is same-origin with the dashboard, so html, xml, js and anything
// unknown must download instead of running.
const INLINE_KINDS = new Set(["image", "video", "audio", "pdf"]);

const CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

/**
 * `GET /api/assets/:name`: the files in the asset store (`assets/store.ts`).
 * It sits under `/api`, so the forward-auth cookie gate applies. Each file is
 * immutable, so responses are cached for a year.
 */
export function assetsRoutes(options: { thumbnails?: ImageThumbnails } = {}): Hono {
  const app = new Hono();
  const thumbnails = options.thumbnails ?? imageThumbnails;

  app.get("/assets/:name", async (c) => {
    const notFound = () => c.json({ error: "Not found" }, 404);
    const match = ASSET_NAME.exec(c.req.param("name"));
    if (!match) return notFound();
    const [name, id, extension] = match;

    const path = join(getAssetsDir(), name);
    let size: number;
    try {
      // lstat: a symlink planted in the store is never followed.
      const info = await lstat(path);
      if (!info.isFile()) return notFound();
      size = info.size;
    } catch {
      return notFound();
    }

    const file = describeFile(name);
    const inline = INLINE_KINDS.has(file.kind);
    const width = thumbnailWidthFor(c.req.query("w"), file.mimeType);
    const headers: Record<string, string> = {
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy": extension === "pdf" ? CSP : `${CSP}; sandbox`,
      ETag: `"${id}"`,
      "X-Content-Type-Options": "nosniff",
    };
    // The header carries no filename, inline or not: a header filename would
    // override the chip's `download` attribute, which names the saved file.
    const disposition = inline ? "inline" : "attachment";
    const baseHeaders: Record<string, string> = {
      ...headers,
      "Accept-Ranges": "bytes",
      "Content-Disposition": disposition,
      "Content-Length": String(size),
      "Content-Type": file.mimeType,
    };

    // A HEAD opens no stream: Hono answers it from this handler's response
    // without reading the body, which would hold the file open.
    const stream = (
      status: number,
      streamHeaders: Record<string, string>,
      start?: number,
      end?: number,
    ) =>
      c.req.method === "HEAD"
        ? new Response(null, { status, headers: streamHeaders })
        : createStreamResponse(path, status, streamHeaders, start, end);

    if (width !== null) {
      return thumbnailResponse({
        thumbnails,
        source: {
          identity: `asset\0${id}`,
          size,
          mimeType: file.mimeType,
          read: () => readFile(path),
        },
        width,
        ifNoneMatch: c.req.header("If-None-Match"),
        headers: { ...headers, "Content-Disposition": disposition },
        original: (etag) => stream(200, { ...baseHeaders, ETag: etag }),
      });
    }

    const validators = (c.req.header("If-None-Match") ?? "").split(",").map((tag) => tag.trim());
    if (validators.some((tag) => tag === "*" || tag.replace(/^W\//, "") === headers.ETag)) {
      return new Response(null, { headers, status: 304 });
    }

    const rangeHeader = c.req.header("range");
    if (rangeHeader && inline && ["video", "audio", "pdf"].includes(file.kind)) {
      const range = parseRangeHeader(rangeHeader, size);
      if (!range) {
        return new Response(null, {
          headers: {
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            "Content-Range": `bytes */${size}`,
          },
          status: 416,
        });
      }
      return stream(
        206,
        {
          ...baseHeaders,
          "Content-Length": String(range.end - range.start + 1),
          "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
        },
        range.start,
        range.end,
      );
    }

    return stream(200, baseHeaders);
  });

  return app;
}
