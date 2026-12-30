import { Hono } from "hono";
import { type RemotePictureOptions, readRemotePicture } from "../../webchat/remote-picture.js";

const MAX_URL_LENGTH = 8_192;

export function remotePictureRoutes(options: RemotePictureOptions = {}): Hono {
  const app = new Hono();
  app.get("/picture", async (c) => {
    const url = c.req.query("url") ?? "";
    const picture =
      url && url.length <= MAX_URL_LENGTH ? await readRemotePicture(url, options) : null;
    if (!picture) return c.json({ error: "Rome cannot read a picture there" }, 404);
    return c.body(new Uint8Array(picture.data), 200, {
      "Content-Type": picture.mimeType,
      // The card loads the picture, and the send loads it again soon after.
      "Cache-Control": "private, max-age=300",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
    });
  });
  return app;
}
