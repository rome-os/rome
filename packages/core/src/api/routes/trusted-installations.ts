// Trusting an installation, and stopping that, from the dashboard. Whether
// each installation is trusted is read with the connection that holds it. The entry
// step lets only the guardian and members this far. Contract:
// docs/design/access.md, behavior 11.

import { Hono } from "hono";
import { createAccess } from "../../access/access.js";
import { type CommunityListing, holdsInstallation } from "../../connections/kind-mount.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import type { ApiDeps } from "../deps.js";

/** Rome Cloud's installation ids are opaque; this bounds what a path may carry. */
const INSTALLATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The installations the official apps' kinds list now, each with whether it
 *  is trusted, and whether every kind that might list one answered. */
export async function communities(
  deps: Pick<ApiDeps, "db" | "connectionKinds">,
): Promise<CommunityListing> {
  const answers = await Promise.allSettled(
    deps.connectionKinds.flatMap((kind) => (kind.installations ? [kind.installations()] : [])),
  );
  const trusted = new Set(await createAccess(deps.db).trusted());
  return {
    communities: answers
      .flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []))
      .map(({ id, name }) => ({ installationId: id, name, trusted: trusted.has(id) })),
    complete: answers.every((answer) => answer.status === "fulfilled"),
  };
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
    const held = holdsInstallation(await communities(deps), id);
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
