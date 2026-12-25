import { Measure, Section } from "@rome-os/ui/page";
import { ListCollection } from "@rome-os/ui/layout-list";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, RefreshCw, Unplug } from "lucide-react";
import { LinkMark } from "@/components/brand-icons/connector-icon";
import { KindBadge, ServicePane } from "@/components/connections/service-page";
import { SearchField } from "@/components/connections/search-field";
import { TileConnect } from "@/components/connections/tile-connect";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState, EmptyStateIcon, EmptyStateTitle } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { resolveRoute, viewRoute } from "@/lib/connection-routes";
import { StatusDot, StatusIndicator } from "@/lib/connection-status";
import { isAddress } from "@/lib/service-address";
import type { ApiConnection, ConnectionsView, Kind } from "@/lib/connections-api";

const TILE_GRID = "grid gap-2 sm:grid-cols-2";
/** A tile: the kind's mark and name, and at most one thing on the right. It is
 *  not itself a button, since that thing can be one (Resolve, Connect). Its name opens the detail from anywhere on it but
 *  its own actions (`TILE_ACTIONS`), and it darkens as a card does only while
 *  the pointer is on the name, so an action never looks like it opens the
 *  detail. */
const ACTION_TILE =
  "relative flex h-16 w-full items-center justify-between gap-3 rounded-[var(--control-r-md)] border border-border bg-surface p-3 transition-colors has-[>button:hover]:bg-accent";
/** Stretches a tile's name button over the whole tile. */
const TILE_NAME = "flex min-w-0 flex-1 items-center gap-3 text-left after:absolute after:inset-0";
/** Keeps a tile's own actions above its stretched name. */
const TILE_ACTIONS = "relative z-10 flex shrink-0 items-center";

/**
 * The Connections tab: a search box over one list of tiles, one tile per kind
 * of connection as core lists it (`kinds`), in the status core gives it.
 *
 * What a tile shows on its right says how the kind stands, so the list has no
 * headings: Resolve while an account needs the guardian, Connected while they
 * all work, Connect while there is none. The list has them in that order, then
 * the kinds this host cannot connect, each by name.
 *
 * Search matches names, and also what a kind with no account does, which its
 * detail states.
 *
 * Where core offers it, Add beside the search connects a service that is not
 * listed, by its URL. A search that finds nothing offers it too.
 */
export function ConnectionsSection({
  kinds,
  connections,
  addByUrl,
  loading,
  error,
  onRefresh,
  onFlash,
}: {
  kinds: Kind[];
  connections: ApiConnection[];
  /** Where core says to add a service by its address, when it adds any. */
  addByUrl?: { start: string };
  loading: boolean;
  error: string | null;
  /** Re-fetch `/api/connections`, after a load error or a
   *  ceremony. Resolves to the fresh lists, or null when the fetch failed. A
   *  background refresh keeps the lists on screen while it loads. */
  onRefresh: (backgroundRefresh?: boolean) => Promise<ConnectionsView | null>;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");

  // Which detail is open (null = closed): a kind, or one account of a kind of
  // several. Track the route, not the kind, so a
  // refresh with the pane open shows the LIVE kind.
  const [selectedRoute, setSelectedRoute] = useState<string | null>(null);
  // Mirrors `selectedRoute` for code that resumes after an await.
  const selectedRouteRef = useRef<string | null>(null);
  const select = (route: string | null) => {
    selectedRouteRef.current = route;
    setSelectedRoute(route);
  };
  const selected = selectedRoute !== null ? resolveRoute(kinds, connections, selectedRoute) : null;

  const [query, setQuery] = useState("");
  const searched = query.trim();
  const needle = searched.toLocaleLowerCase();
  // What a kind does, as its detail lists it. The tile's tooltip shows the
  // first line; search reads every line.
  const bulletsOf = (kind: Kind): string[] => kind.about?.lines ?? [];
  const describe = (kind: Kind): string => bulletsOf(kind)[0] ?? "";
  // A kind's name includes its accounts' and its other ways'.
  const matches = (kind: Kind, withDescription: boolean) =>
    !needle ||
    [
      kind.name,
      kind.host,
      ...kind.accounts.flatMap((account) => [account.name, account.handle]),
      ...(kind.otherWays ?? []).map((way) => way.name),
      ...(withDescription ? bulletsOf(kind) : []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase()
      .includes(needle);

  const needsAttention = (kind: Kind) => kind.status !== null && kind.status.state !== "working";
  const unavailable = (kind: Kind) =>
    kind.accounts.length === 0 && kind.connect !== null && "unavailable" in kind.connect;
  const place = (kind: Kind) => {
    if (kind.accounts.length > 0) return needsAttention(kind) ? 0 : 1;
    return unavailable(kind) ? 3 : 2;
  };
  const shown = kinds
    .filter((kind) => matches(kind, kind.accounts.length === 0))
    .sort((a, b) => place(a) - place(b) || a.name.localeCompare(b.name));
  const addButton = useRef<HTMLButtonElement>(null);
  // Add starts from what a search did not find.
  const missed = shown.length === 0 ? searched : "";
  const adds = isAddress(missed) ? { name: "", address: missed } : { name: missed, address: "" };

  // The tile the open pane belongs to: its kind's, for an account too.
  const paneTile = selected ? selected.kind.kind : null;

  // The open pane hides the grids, which drops the tile's focus and scroll
  // position, so its tile takes both back once the grids show again. The tile
  // is looked up by id, since connecting from the pane moves it to Connected.
  const grids = useRef<HTMLDivElement>(null);
  const lastPaneTile = useRef<string | null>(null);
  useEffect(() => {
    const from = lastPaneTile.current;
    lastPaneTile.current = paneTile;
    if (paneTile !== null || from === null) return;
    const tile = [...(grids.current?.querySelectorAll("[data-card]") ?? [])].find(
      (element) => element.getAttribute("data-card") === from,
    );
    tile?.scrollIntoView?.({ block: "nearest" });
    tile?.querySelector("button")?.focus({ preventScroll: true });
  }, [paneTile]);

  const tileSlot = (id: string, tile: ReactNode) => (
    <div key={id} data-card={id} className="min-w-0 scroll-mt-16">
      {tile}
    </div>
  );

  const refreshInBackground = () => void onRefresh(true);

  // A tile whose name opens the kind and whose own actions sit beside it.
  const actionTile = (kind: Kind, name: ReactNode, actions: ReactNode) =>
    tileSlot(
      kind.kind,
      <div className={ACTION_TILE}>
        <button
          type="button"
          onClick={() => select(kind.kind)}
          title={kind.accounts.length === 0 ? describe(kind) || undefined : undefined}
          className={TILE_NAME}
          aria-label={`Open ${kind.name}`}
        >
          <KindBadge kind={kind} />
          {name}
        </button>
        {actions ? <span className={TILE_ACTIONS}>{actions}</span> : null}
      </div>,
    );

  // Every tile reads the same way: the kind's mark and name, then at most one
  // thing on the right, which says how the kind stands or what the guardian can
  // do. The details of each live in the kind's detail.
  const renderTile = (kind: Kind) => {
    let action: ReactNode = null;
    if (needsAttention(kind)) {
      action = (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => select(kind.kind)}
          aria-label={t("connections.tile.fixOf", { name: kind.name })}
        >
          {t("connections.tile.fix")}
        </Button>
      );
    } else if (kind.accounts.length > 0) {
      action = (
        <StatusIndicator
          status={{ label: t("connections.tile.connected"), tone: "success" }}
          className="gap-1 text-aux"
        />
      );
    } else if (kind.kind === "shopify" && kind.connect && "start" in kind.connect) {
      // Its page says first which stores can connect while Shopify reviews Rome OS.
      action = (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => select(kind.kind)}
          aria-label={t("connections.connectService", { name: kind.name })}
        >
          {t("common.connect")}
        </Button>
      );
    } else if (kind.connect && "start" in kind.connect) {
      action = (
        <TileConnect
          service={kind.kind}
          name={kind.name}
          start={kind.connect.start}
          pageArrow={false}
          onRefresh={refreshInBackground}
          onFlash={onFlash}
        />
      );
    }
    return actionTile(
      kind,
      <span className="flex min-w-0 flex-col">
        <span
          className={
            unavailable(kind)
              ? "truncate text-ui text-muted-foreground"
              : "truncate text-ui text-foreground"
          }
        >
          {kind.name}
        </span>
        {kind.host && !needsAttention(kind) ? (
          <span className="truncate text-aux text-muted-foreground">{kind.host}</span>
        ) : kind.accounts.length > 1 && !needsAttention(kind) ? (
          <span className="truncate text-aux text-muted-foreground">
            {t("connections.tile.accounts", { n: kind.accounts.length })}
          </span>
        ) : null}
        {needsAttention(kind) ? (
          <span className="flex items-center gap-1 text-aux text-muted-foreground">
            <StatusDot tone="attention" />
            {t("connections.tile.attention")}
          </span>
        ) : null}
      </span>,
      action,
    );
  };

  // A freshly added account is not listed until the lists refetch, so
  // refetch first and point the pane at it only once it is listed.
  // Otherwise the pane would close, then reopen by itself when a later poll
  // lists it. A pane the guardian closed, or moved elsewhere, during the add
  // stays where they left it.
  const openAccount = async (connectionId: string) => {
    const from = selectedRouteRef.current;
    const fresh = await onRefresh(true);
    const view = fresh && resolveRoute(fresh.kinds, fresh.connections, connectionId);
    if (!view) throw new Error(`Account ${connectionId} is not listed yet.`);
    if (from !== null && selectedRouteRef.current === from) select(viewRoute(view));
  };

  // While loading, the list draws as many tiles as it last held, and Add keeps its
  // place beside the search if it was last there.
  const listed = !loading && !error;
  const skeletonTiles = useRememberedCount("connections", listed ? kinds.length : undefined, 10);
  const addButtons = useRememberedCount(
    "connections.add",
    listed ? Number(addByUrl !== undefined) : undefined,
    1,
  );

  // A service just added opens at its page, which says what it lets the agent do.
  const openAdded = async (connectionId: string | null) => {
    const fresh = await onRefresh(true);
    const view =
      fresh && connectionId && resolveRoute(fresh.kinds, fresh.connections, connectionId);
    if (!view || selectedRouteRef.current !== null) return;
    // The search has served, and the whole list should be there to go back to.
    setQuery("");
    select(viewRoute(view));
  };

  return (
    <Measure className="space-y-6">
      <Section>
        {!loading && error ? (
          <Alert variant="destructive">
            <CircleAlert aria-hidden />
            <AlertTitle>{t("connections.errorTitle")}</AlertTitle>
            <AlertDescription>
              <p>{error}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3"
                onClick={() => void onRefresh()}
              >
                <RefreshCw data-icon="inline-start" aria-hidden />
                {t("page.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : !loading && kinds.length === 0 ? (
          <EmptyState className="rounded-8 border border-dashed border-border bg-surface/50">
            <EmptyStateIcon>
              <Unplug aria-hidden />
            </EmptyStateIcon>
            <EmptyStateTitle>{t("connections.emptyTitle")}</EmptyStateTitle>
          </EmptyState>
        ) : (
          <div ref={grids} hidden={paneTile !== null}>
            {/* The list runs past the dialog, so its search stays in reach. */}
            <div className="sticky top-0 z-20 bg-app-canvas pt-1 pb-4">
              <div className="flex items-center gap-2">
                <SearchField
                  label={t("connections.search.placeholder")}
                  value={query}
                  onChange={setQuery}
                />
                {addByUrl ? (
                  <TileConnect
                    service="add-by-url"
                    name={t("connections.addByUrl.title")}
                    start={addByUrl.start}
                    adds={adds}
                    buttonRef={addButton}
                    // No list names a service before it connects, so nothing could
                    // finish an attempt this button left behind.
                    cancelOnLeave
                    mark={<LinkMark />}
                    onConnected={({ connectionId }) => void openAdded(connectionId ?? null)}
                    onRefresh={refreshInBackground}
                    onFlash={onFlash}
                  />
                ) : loading && addButtons > 0 ? (
                  <Button type="button" variant="outline" className="shrink-0" disabled>
                    {t("connections.addByUrl.add")}
                  </Button>
                ) : null}
              </div>
            </div>
            {loading ? (
              <ConnectionsSkeleton label={t("connections.loading")} tiles={skeletonTiles} />
            ) : shown.length > 0 ? (
              <ListCollection
                role="region"
                aria-label={t("tabs.Connections")}
                className={TILE_GRID}
              >
                {shown.map(renderTile)}
              </ListCollection>
            ) : (
              <div className="flex flex-wrap items-center gap-3 text-ui text-foreground">
                <p className="wrap-anywhere">
                  {t("connections.search.noMatch.all", { query: searched })}
                </p>
                {addByUrl ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => addButton.current?.click()}
                  >
                    {t("connections.search.noMatch.add")}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        )}

        {selected ? (
          <ServicePane
            // Each opens fresh, never mid-confirmation.
            key={viewRoute(selected)}
            view={selected}
            connections={connections}
            // An account's page steps back to its service's.
            onClose={() => select(selected.account ? selected.kind.kind : null)}
            onOpen={select}
            // In the background: a foreground refresh swaps the grids for a
            // loading skeleton, which would show above the pane.
            onRefresh={refreshInBackground}
            onFlash={onFlash}
            onOpenAccount={openAccount}
          />
        ) : null}
      </Section>
    </Measure>
  );
}

/** The tiles while they load, under the search box, which is already there. */
function ConnectionsSkeleton({ label, tiles }: { label: string; tiles: number }) {
  return (
    <div className={TILE_GRID} role="status" aria-label={label}>
      {Array.from({ length: tiles }, (_, index) => (
        <Skeleton key={index} className="h-16 rounded-[var(--control-r-md)]" />
      ))}
    </div>
  );
}
