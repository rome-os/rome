// The Connections routes for a service Composio connects, whose kind and
// account are `composio:<service>`: the routes that list, start and
// disconnect connections hand those ids here.

import type { Context } from "hono";
import {
  type ComposioAccounts,
  ComposioUnavailableError,
  composioId,
  composioServiceOf,
} from "../../connections/composio/index.js";
import { createLogger } from "../../logger.js";
import type { ApiDeps } from "../deps.js";

const log = createLogger("composio-connections");

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** How long the Connections list waits on Composio before it goes on without it. */
const COMPOSIO_LIST_DEADLINE_MS = 3000;

/** Rome's Composio accounts, or null when Composio fails or does not answer
 *  within the deadline, so the list goes on without them. */
export async function readComposioAccounts(
  deps: ApiDeps,
  deadlineMs = COMPOSIO_LIST_DEADLINE_MS,
): Promise<ComposioAccounts | null> {
  if (!deps.composio) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deadlineMs);
  });
  try {
    const answer = await Promise.race([deps.composio.accounts(), late]);
    if (answer !== "late") return answer;
    log.warn("Composio did not list accounts in time", { deadlineMs });
    return null;
  } catch (err) {
    log.warn("Could not list Composio accounts", { error: message(err) });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** `POST /api/connections/composio:<service>/start`: the page on Composio
 *  where the guardian allows the service, as a setup that waits on it. That
 *  page ends on Rome Cloud's own page, never on this Rome; the account shows
 *  in the Connections list once the guardian allowed it. */
export async function startComposioConnection(c: Context, deps: ApiDeps, id: string) {
  const service = composioServiceOf(id);
  // A service Rome connects itself is listed only so its leftover account can
  // be disconnected; it starts no new one.
  if (!service?.offered || !deps.composio) return c.json({ error: "Unknown connection." }, 404);
  try {
    const outcome = await deps.composio.start(service);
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
