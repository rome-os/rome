// Trusting an installation, and stopping that, from the dashboard. Whether
// each installation is trusted is read with the connection that holds it. The entry
// step lets only the guardian and members this far. Contract:
// docs/design/access.md, behavior 11.

import { Hono } from "hono";
import { createAccess } from "../../access/access.js";
import type { ListedCommunity } from "../../connections/agent-tools.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import type { ApiDeps } from "../deps.js";

/** Rome Cloud's installation ids are opaque; this bounds what a path may carry. */
const INSTALLATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Whether Rome is in the installation now: true when a kind lists it, false
 *  when every kind answered without it, null when a kind that might list it
 *  could not say. */
async function holds(deps: Pick<ApiDeps, "connectionKinds">, id: string): Promise<boolean | null> {
  const answers = await Promise.allSettled(
    deps.connectionKinds.flatMap((kind) => (kind.installations ? [kind.installations()] : [])),
  );
  if (
    answers.some(
      (answer) =>
        answer.status === "fulfilled" &&
        answer.value.some((installation) => installation.id === id),
    )
  ) {
    return true;
  }
  return answers.some((answer) => answer.status === "rejected") ? null : false;
}

/** The installations Rome is in now, each with whether it is trusted; null
 *  when a kind that might list one could not say. */
export async function communities(
  deps: Pick<ApiDeps, "db" | "connectionKinds">,
): Promise<ListedCommunity[] | null> {
  const answers = await Promise.allSettled(
    deps.connectionKinds.flatMap((kind) => (kind.installations ? [kind.installations()] : [])),
  );
  if (answers.some((answer) => answer.status === "rejected")) return null;
  const access = createAccess(deps.db);
  return Promise.all(
    answers
      .flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []))
      .map(async ({ id, name }) => ({
        installationId: id,
        name,
        trusted: await access.isTrusted(id),
      })),
  );
}

export function trustedInstallationsRoutes(deps: Pick<ApiDeps, "db" | "connectionKinds">): Hono {
  const app = new Hono();
  const base = "/access/trusted-installations";
  const access = createAccess(deps.db);

  // Trusting needs an installation Rome is in now, so an id of one Rome left,
  // which a later binding never takes again, cannot be trusted.
  app.put(`${base}/:installationId`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const id = c.req.param("installationId");
    if (!INSTALLATION_ID.test(id)) return c.json({ error: "Unknown installation." }, 400);
    const held = await holds(deps, id);
    if (held === null) {
      return c.json(
        { error: "Rome can't tell which communities it is in right now. Try again later." },
        503,
      );
    }
    if (!held) return c.json({ error: "Rome is not in this community now." }, 404);
    await access.trust(id);
    return c.json({ installationId: id, trusted: true });
  });

  // Stopping works on any id, so a community Rome left can still be let go.
  app.delete(`${base}/:installationId`, async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const id = c.req.param("installationId");
    if (!INSTALLATION_ID.test(id)) return c.json({ error: "Unknown installation." }, 400);
    await access.stopTrusting(id);
    return c.json({ installationId: id, trusted: false });
  });

  return app;
}
