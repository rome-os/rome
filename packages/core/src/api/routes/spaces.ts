// Where Rome listens, read and changed from the dashboard. The entry step lets
// only the guardian and members this far, who may change a chat's settings
// too. Vocabulary: docs/design/connections.md.

import type { SpaceListening, SpacesPage } from "@rome/api-types/spaces";
import { Effect } from "effect";
import { Hono } from "hono";
import { z } from "zod";
import { settled } from "../../connections/index.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import type { ApiDeps } from "../deps.js";

/** Bounds what a change can store, since an app is never asked whether it has
 *  the space. */
const id = z.string().min(1).max(256);

const changeSchema = z.object({
  account: z.object({ platform: id, id }),
  id,
  listening: z.boolean(),
});

export function spacesRoutes({ messaging }: Pick<ApiDeps, "messaging">): Hono {
  const app = new Hono();

  app.get("/spaces", async (c) => {
    const page: SpacesPage = await settled(messaging.spaces());
    return c.json(page);
  });

  app.patch("/spaces", async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const body = changeSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) {
      return c.json({ error: "Name an account, a space id and whether Rome listens." }, 400);
    }
    const { listening, ...space } = body.data;
    const refused = await settled(
      messaging.setListening(space, listening).pipe(
        Effect.as(null),
        Effect.catchTag("NoSuchSpace", ({ message }) => Effect.succeed(message)),
      ),
    );
    if (refused !== null) return c.json({ error: refused }, 404);
    const changed: SpaceListening = body.data;
    return c.json(changed);
  });

  return app;
}
