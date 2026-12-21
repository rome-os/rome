// Rome's own connections, the ones Connections keeps, as a source of the
// Connections routes. Beyond the source's kinds, the list carries each of
// Rome's connections in detail (`views`), which only Rome's own have.

import { KIND_EXCLUDES, kindEntries } from "@rome/api-types/connection-kind-entries";
import type { Context } from "hono";
import { disconnectConnection, startConnectionSetup } from "../../connections/index.js";
import { createRomeCloudOAuthStartUrl } from "../../connections/oauth/rome-cloud-oauth.js";
import { returnOriginOf } from "../../lib/return-origin.js";
import type { ConnectionSource } from "../connection-source.js";
import type { ApiDeps } from "../deps.js";
import { requireConnectionRegistry, requireSetupManager } from "../helpers.js";
import { kindOffered } from "../kinds-on-trial.js";
import { type ConnectionView, listConnectionViews, offersKind } from "../connection-views.js";
import { originOf, requestRomeCloudAccount, wireState } from "../setup-wire.js";

export interface RomeSource extends ConnectionSource {
  /** Every connection and offerable placeholder in detail, read once per source. */
  views(): Promise<ConnectionView[]>;
}

/** Rome's own connections for one request: its views are read once, and its
 *  kinds are made from them. */
export function romeSource(deps: ApiDeps): RomeSource {
  const registry = requireConnectionRegistry(deps);
  let views: Promise<ConnectionView[]> | undefined;
  const source: RomeSource = {
    views: () => {
      views ??= listConnectionViews(deps);
      return views;
    },
    owns: (id) =>
      Boolean(registry.getDescriptor(id)) || registry.all().some((conn) => conn.id === id),
    // Which kinds the list shows is decided here, not in the dashboard or the
    // iOS app, which draw `kinds` as given (docs/design/connections.md).
    kinds: async () =>
      kindEntries(await source.views(), {
        excludesOf: (kind) => KIND_EXCLUDES[kind] ?? [],
        offers: (kind) => offersKind(registry, kind),
        finishesOn: (kind) => registry.getDescriptor(kind)?.finishesOn,
      }).filter((entry) => registry.getDescriptor(entry.kind)?.unlisted !== true),
    start: (c, id) => start(c, deps, id),
    async disconnect(c, id) {
      const outcome = await disconnectConnection(registry, deps.setupManager, id);
      if (outcome.status === "not-found") return c.json({ error: "Unknown connection." }, 404);
      return c.json({ ok: true, ...(outcome.warning ? { warning: outcome.warning } : {}) });
    },
  };
  return source;
}

/** A kind, for a new account (its first, or another), or an account, to
 *  reconnect it. The kind's descriptor names the grant. */
async function start(c: Context, deps: ApiDeps, idOrKind: string): Promise<Response> {
  const registry = requireConnectionRegistry(deps);
  const account = registry.all().find((conn) => conn.id === idOrKind);
  const kind = account?.connectionKind ?? idOrKind;
  const descriptor = registry.getDescriptor(kind);
  if (!descriptor) return c.json({ error: `Unknown connection "${idOrKind}".` }, 404);
  // Shopify starts at its install page, which asks for the store itself.
  if (kind === "shopify") {
    const link = createRomeCloudOAuthStartUrl(kind, {
      reconnect: account?.state() === "broken",
    });
    if (!link.available || !link.connectUrl) {
      return c.json({ error: link.unavailableReason ?? "This Rome cannot connect it." }, 409);
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      connectionKind: kind,
      state: { status: "awaiting-redirect", url: link.connectUrl },
    });
  }
  const body = await c.req
    .json<{ force?: unknown; returnOrigin?: unknown; chatId?: unknown }>()
    .catch(() => ({}) as { force?: unknown; returnOrigin?: unknown; chatId?: unknown });
  const startedBy = await requestRomeCloudAccount();
  const returnOrigin = returnOriginOf(c.req.header("origin"), body.returnOrigin);
  const outcome = await startConnectionSetup(
    {
      registry,
      manager: requireSetupManager(deps),
      offered: kindOffered,
      ...(deps.connectOrigins ? { origins: deps.connectOrigins } : {}),
    },
    {
      ...(await originOf(body.chatId)),
      idOrKind,
      grant: descriptor.grant,
      // Cancels the live setup and starts over, as the grant's setup route does.
      force: body.force === true,
      another: !account && registry.find(kind).some((conn) => conn.state() !== null),
      ...(startedBy ? { startedBy } : {}),
      ...(returnOrigin ? { returnOrigin } : {}),
    },
  );
  if (outcome.status === "refused") return c.json({ error: outcome.error }, outcome.code);
  c.header("Cache-Control", "no-store");
  return c.json({ ...outcome.started, state: wireState(outcome.started.state) });
}
