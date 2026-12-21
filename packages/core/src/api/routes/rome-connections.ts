// Rome's own connections, the ones Connections keeps, as a source of the
// Connections routes. Beyond the source's kinds, the list carries each of
// Rome's connections in detail (`views`), which only Rome's own have.

import { KIND_EXCLUDES, kindEntries } from "@rome/api-types/connection-kind-entries";
import { disconnectConnection, startConnectionSetup } from "../../connections/index.js";
import { createRomeCloudOAuthStartUrl } from "../../connections/oauth/rome-cloud-oauth.js";
import {
  type ConnectionSource,
  refused,
  type StartOutcome,
  type StartRequest,
} from "../connection-source.js";
import type { ApiDeps } from "../deps.js";
import { requireConnectionRegistry, requireSetupManager } from "../helpers.js";
import { kindOffered } from "../kinds-on-trial.js";
import { type ConnectionView, listConnectionViews, offersKind } from "../connection-views.js";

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
    start: (id, request) => start(deps, id, request),
    async disconnect(id) {
      const outcome = await disconnectConnection(registry, deps.setupManager, id);
      if (outcome.status === "not-found") return refused("unknown", "Unknown connection.");
      return { status: "disconnected", ...(outcome.warning ? { warning: outcome.warning } : {}) };
    },
  };
  return source;
}

const REASON_OF_CODE = { 400: "invalid", 404: "unknown", 409: "conflict" } as const;

/** A kind, for a new account (its first, or another), or an account, to
 *  reconnect it. The kind's descriptor names the grant. */
async function start(
  deps: ApiDeps,
  idOrKind: string,
  request: StartRequest,
): Promise<StartOutcome> {
  const registry = requireConnectionRegistry(deps);
  const account = registry.all().find((conn) => conn.id === idOrKind);
  const kind = account?.connectionKind ?? idOrKind;
  const descriptor = registry.getDescriptor(kind);
  if (!descriptor) return refused("unknown", `Unknown connection "${idOrKind}".`);
  // Shopify starts at its install page, which asks for the store itself.
  if (kind === "shopify") {
    const link = createRomeCloudOAuthStartUrl(kind, {
      reconnect: account?.state() === "broken",
    });
    if (!link.available || !link.connectUrl) {
      return refused("conflict", link.unavailableReason ?? "This Rome cannot connect it.");
    }
    return {
      status: "started",
      connectionKind: kind,
      state: { status: "awaiting-redirect", url: link.connectUrl },
    };
  }
  const outcome = await startConnectionSetup(
    {
      registry,
      manager: requireSetupManager(deps),
      offered: kindOffered,
      ...(deps.connectOrigins ? { origins: deps.connectOrigins } : {}),
    },
    {
      ...request,
      idOrKind,
      grant: descriptor.grant,
      another: !account && registry.find(kind).some((conn) => conn.state() !== null),
    },
  );
  if (outcome.status === "refused") return refused(REASON_OF_CODE[outcome.code], outcome.error);
  return { status: "started", ...outcome.started };
}
