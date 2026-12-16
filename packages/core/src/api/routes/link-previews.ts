import { Hono } from "hono";
import type { LinkPreviewResponse } from "@rome/api-types/link-preview";
import type { ApiDeps } from "../deps.js";

/** The longest link read; a longer one has no card. */
const MAX_URL_LENGTH = 2_048;

export function linkPreviewRoutes(deps: Pick<ApiDeps, "linkPreviews">): Hono {
  const app = new Hono();
  // The card for a link in a chat. Every link the dashboard leaves Rome for is
  // asked about here, and core alone decides which have a card: a link
  // without one answers null at once, with no request to anyone.
  app.get("/link-preview", async (c) => {
    const url = c.req.query("url") ?? "";
    const preview =
      deps.linkPreviews && url && url.length <= MAX_URL_LENGTH
        ? await deps.linkPreviews.read(url)
        : null;
    return c.json({ preview } satisfies LinkPreviewResponse);
  });
  return app;
}
