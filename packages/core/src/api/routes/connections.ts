// The Connections routes: the list, one connection, and disconnecting one.
// Vocabulary: docs/design/connections.md.

import { withAbout } from "@rome/api-types/connection-about";
import { Hono } from "hono";
import { accountLinkOf } from "../../chats/connected-accounts/account-links.js";
import { agentOfKindIn } from "../../concierge/on-connection.js";
import type { ConnectionRegistry } from "../../connections/index.js";
import type { Connection } from "../../connections/types.js";
import { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import { sourceOwning } from "../connection-source.js";
import {
  buildConnectionView,
  buildGrantDetails,
  finishConnectionViews,
  listConnectionViews,
  loadGrant,
  setupsStartedBy,
} from "../connection-views.js";
import type { ApiDeps } from "../deps.js";
import { requireConnectionRegistry } from "../helpers.js";
import { readerLanguage } from "../reader-language.js";
import { requestRomeCloudAccount } from "../setup-wire.js";
import { STATUS_OF_REFUSAL, connectionSourcesOf } from "./connection-sources.js";

export function connectionsRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  const findConnection = (registry: ConnectionRegistry, id: string): Connection | undefined =>
    registry.all().find((c) => c.id === id);
  const channels = new ChannelRecordsRepository(deps.db, accountLinkOf(deps.connectionRegistry));

  // `?platform=&accountId=` finds the connection that reaches an account, so
  // it lists no placeholders. An account id means nothing without its platform.
  app.get("/connections", async (c) => {
    const platform = c.req.query("platform");
    const accountId = c.req.query("accountId");
    if (accountId !== undefined && platform === undefined) {
      return c.json({ error: "Name the platform an account id is on." }, 400);
    }
    if (platform !== undefined) {
      c.header("Cache-Control", "no-store");
      return c.json({ connections: await listConnectionViews(deps, { platform, accountId }) });
    }
    const sources = connectionSourcesOf(deps);
    const [kinds, connections] = await Promise.all([
      Promise.all(sources.map((source) => source.kinds())).then((each) => each.flat()),
      sources[0].views(),
    ]);
    c.header("Cache-Control", "no-store");
    // What each kind does is written here, in the reader's language, so no
    // client keeps its own copy of the words.
    const language = await readerLanguage(c.req.header("accept-language"), deps.settingsRepo);
    return c.json({ kinds: withAbout(kinds, language), connections });
  });

  app.get("/connections/:id", async (c) => {
    const registry = requireConnectionRegistry(deps);
    const conn = findConnection(registry, c.req.param("id"));
    if (!conn) return c.json({ error: "Unknown connection." }, 404);
    const record = await loadGrant(registry, conn);
    const [view] = await finishConnectionViews(
      registry,
      [
        buildConnectionView(
          registry,
          conn,
          record,
          setupsStartedBy(deps.setupManager ?? null, await requestRomeCloudAccount()),
          channels.byConnection(conn.id) ?? null,
          agentOfKindIn(registry)(conn.connectionKind),
        ),
      ],
      deps.githubAppInstall,
    );
    c.header("Cache-Control", "no-store");
    return c.json({ connection: { ...view, grantDetails: buildGrantDetails(conn, record) } });
  });

  app.delete("/connections/:id", async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const id = c.req.param("id");
    const source = sourceOwning(connectionSourcesOf(deps), id);
    if (!source) return c.json({ error: "Unknown connection." }, 404);
    const outcome = await source.disconnect(id);
    if (outcome.status === "refused") {
      return c.json({ error: outcome.error }, STATUS_OF_REFUSAL[outcome.reason]);
    }
    return c.json({ ok: true, ...(outcome.warning ? { warning: outcome.warning } : {}) });
  });

  return app;
}
