// The services Composio connects, as a source of the Connections routes: their
// kinds and accounts are `composio:<service>`.

import type { Context } from "hono";
import {
  type ComposioAccounts,
  type ComposioConnections,
  ComposioUnavailableError,
  composioId,
  composioServiceOf,
  isComposioId,
} from "../../composio/index.js";
import { createLogger } from "../../logger.js";
import type { ConnectionSource } from "../connection-source.js";
import { composioKindEntries } from "./connection-kinds.js";

const log = createLogger("composio-connections");

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** How long the Connections list waits on Composio before it goes on without it. */
const COMPOSIO_LIST_DEADLINE_MS = 3000;

export function composioSource(
  composio: ComposioConnections,
  deadlineMs = COMPOSIO_LIST_DEADLINE_MS,
): ConnectionSource {
  return {
    owns: isComposioId,
    async kinds() {
      const accounts = await readAccounts(composio, deadlineMs);
      return accounts ? composioKindEntries(accounts) : [];
    },
    start: (c, id) => start(c, composio, id),
    disconnect: (c, id) => disconnect(c, composio, id),
  };
}

/** Rome's Composio accounts, or null when Composio fails or does not answer
 *  within the deadline. */
async function readAccounts(
  composio: ComposioConnections,
  deadlineMs: number,
): Promise<ComposioAccounts | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deadlineMs);
  });
  try {
    const answer = await Promise.race([composio.accounts(), late]);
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

/** The page on Composio where the guardian allows the service, as a setup
 *  that waits on it. That page ends on Rome Cloud's own page, never on this
 *  Rome; the account shows in the Connections list once the guardian allowed it. */
async function start(c: Context, composio: ComposioConnections, id: string) {
  const service = composioServiceOf(id);
  // A service Rome connects itself is listed only so its leftover account can
  // be disconnected; it starts no new one.
  if (!service?.offered) return c.json({ error: "Unknown connection." }, 404);
  try {
    const outcome = await composio.start(service);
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

/** Composio deletes Rome's account there. */
async function disconnect(c: Context, composio: ComposioConnections, id: string) {
  const service = composioServiceOf(id);
  if (!service) return c.json({ error: "Unknown connection." }, 404);
  try {
    await composio.disconnect(service);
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
