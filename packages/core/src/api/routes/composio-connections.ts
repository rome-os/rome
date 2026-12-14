// The Connections routes for a service Composio connects, whose kind and
// account are `composio:<service>`: the routes that list, start and
// disconnect connections hand those ids here.

import { Hono, type Context } from "hono";
import {
  type ComposioAccounts,
  ComposioUnavailableError,
  composioId,
  composioServiceOf,
} from "../../connections/composio/index.js";
import { getExternalRequestOrigin } from "../../lib/request-origin.js";
import { createLogger } from "../../logger.js";
import type { ApiDeps } from "../deps.js";

const log = createLogger("composio-connections");

/** Where Composio sends the guardian back after they allow a service. */
const RETURN_PATH = "/api/connections/composio/return";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Rome's Composio accounts, or null when Composio cannot answer, so the
 *  list goes on without them. */
export async function readComposioAccounts(deps: ApiDeps): Promise<ComposioAccounts | null> {
  if (!deps.composio) return null;
  try {
    return await deps.composio.accounts();
  } catch (err) {
    log.warn("Could not list Composio accounts", { error: message(err) });
    return null;
  }
}

/** `POST /api/connections/composio:<service>/start`: the page on Composio
 *  where the guardian allows the service, as a setup that waits on it. */
export async function startComposioConnection(c: Context, deps: ApiDeps, id: string) {
  const service = composioServiceOf(id);
  // A service Rome connects itself is listed only so its leftover account can
  // be disconnected; it starts no new one.
  if (!service?.offered || !deps.composio) return c.json({ error: "Unknown connection." }, 404);
  const callbackUrl = `${getExternalRequestOrigin(c.req.raw).origin}${RETURN_PATH}`;
  try {
    const outcome = await deps.composio.start(service, callbackUrl);
    c.header("Cache-Control", "no-store");
    return c.json({
      connectionKind: id,
      state:
        outcome.kind === "redirect"
          ? { status: "awaiting-redirect", url: outcome.url }
          : { status: "done", grant: { connectionId: composioId(service.toolkit) } },
    });
  } catch (err) {
    if (err instanceof ComposioUnavailableError) return c.json({ error: err.message }, 409);
    log.warn("Could not start a Composio connection", {
      toolkit: service.toolkit,
      error: message(err),
    });
    return c.json(
      { error: `Composio could not start connecting ${service.name}. Try again.` },
      502,
    );
  }
}

/** `DELETE /api/connections/composio:<service>`: Composio deletes Rome's account there. */
export async function disconnectComposioConnection(c: Context, deps: ApiDeps, id: string) {
  const service = composioServiceOf(id);
  if (!service || !deps.composio) return c.json({ error: "Unknown connection." }, 404);
  try {
    await deps.composio.disconnect(service);
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof ComposioUnavailableError) return c.json({ error: err.message }, 409);
    log.warn("Could not disconnect a Composio connection", {
      toolkit: service.toolkit,
      error: message(err),
    });
    return c.json({ error: `Composio could not disconnect ${service.name}. Try again.` }, 502);
  }
}

/**
 * Composio sends the guardian here once they allowed the service or gave up.
 * Composio has recorded the account either way, and the next list reads it,
 * so this only takes the guardian back to Connections.
 */
export function composioReturnRoutes(): Hono {
  const app = new Hono();
  app.get("/connections/composio/return", (c) => c.redirect("/settings/connections", 302));
  return app;
}
