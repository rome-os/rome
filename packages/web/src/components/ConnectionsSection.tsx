import { Measure, Section } from "@rome-os/ui/page";
import { ListCollection } from "@rome-os/ui/layout-list";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, CircleAlert, RefreshCw, Search, Unplug, X } from "lucide-react";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { LinkMark } from "@/components/brand-icons/connector-icon";
import { ConnectionDetailBody } from "@/components/ConnectionDetail";
import { DetailPane } from "@/components/connections/detail-pane";
import { KindBadge, KindDetailPane } from "@/components/connections/kind-detail";
import { TileConnect } from "@/components/connections/tile-connect";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState, EmptyStateIcon, EmptyStateTitle } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useRememberedCount } from "@/hooks/use-remembered-count";
import { resolveRoute, viewRoute } from "@/lib/connection-cards";
import { connectionStatus, StatusIndicator } from "@/lib/connection-status";
import { isImeCompositionEvent } from "@rome-os/ui/keyboard-submit";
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
 * The Connections tab: a search box, then three grids of tiles, Needs
 * attention, Connected and Add, one tile per kind of connection as core
 * lists it (`kinds`), in the status core gives it.
 *
 * A kind of one account shows that account on its tile, with the button that fixes it:
 * Reconnect, or Finish setup into its detail. A kind of several accounts shows only
 * its name, with a dot while one of them needs the guardian; its detail lists
 * them. A kind with no account sits under Add with its Connect. Composio's
 * kinds sit below Rome's own in More services, closed until the guardian
 * opens it.
 *
 * Search matches names in every list, and also what a kind with no account
 * does, which its detail states. A search shows its matches in More services
 * whether or not the guardian opened it.
 *
 * Add by URL closes Rome's own kinds under Add where core offers it.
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
  const needle = query.trim().toLocaleLowerCase();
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

  const connectedKinds = kinds.filter((kind) => kind.accounts.length > 0);
  const needsAttention = (kind: Kind) => kind.status !== null && kind.status.state !== "working";
  const workingKinds = connectedKinds.filter((kind) => !needsAttention(kind));
  const shownAttention = connectedKinds.filter(
    (kind) => needsAttention(kind) && matches(kind, false),
  );
  const shownConnected = workingKinds.filter((kind) => matches(kind, false));
  const shownAvailable = kinds.filter(
    (kind) => kind.accounts.length === 0 && kind.origin === "rome" && matches(kind, true),
  );
  const moreKinds = kinds.filter(
    (kind) => kind.accounts.length === 0 && kind.origin === "composio",
  );
  const shownMore = moreKinds.filter((kind) => matches(kind, true));
  // More services shows while Composio offers a kind, and during a search
  // only for a match.
  const showMore = needle ? shownMore.length > 0 : moreKinds.length > 0;
  const [moreOpen, setMoreOpen] = useState(false);
  const nothingMatches =
    needle !== "" &&
    !showMore &&
    shownAttention.length === 0 &&
    shownConnected.length === 0 &&
    shownAvailable.length === 0;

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
    <div key={id} data-card={id} className="min-w-0">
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
  // thing on the right, which says what the guardian can do. Fix while the
  // kind needs them, Connect while it has no account, a chevron into its
  // detail while it works. The details of each live in the kind's detail.
  const renderTile = (kind: Kind) => {
    const unavailable =
      kind.accounts.length === 0 && kind.connect !== null && "unavailable" in kind.connect;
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
      action = <ChevronRight className="size-4 text-subtle-foreground" aria-hidden />;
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
            unavailable
              ? "truncate text-ui text-muted-foreground"
              : "truncate text-ui text-foreground"
          }
        >
          {kind.name}
        </span>
        {kind.host ? (
          <span className="truncate text-aux text-muted-foreground">{kind.host}</span>
        ) : null}
      </span>,
      action,
    );
  };

  // Shown during a search too: a service no tile matches can be added here,
  // and an attempt under way keeps its tile.
  const addByUrlTile = (start: string) =>
    tileSlot(
      "add-by-url",
      <div className={ACTION_TILE}>
        <span className="flex min-w-0 flex-1 items-center gap-3">
          <LinkMark />
          <span className="truncate text-ui text-foreground">
            {t("connections.addByUrl.title")}
          </span>
        </span>
        <span className={TILE_ACTIONS}>
          <TileConnect
            service="add-by-url"
            name={t("connections.addByUrl.title")}
            start={start}
            byAddress
            // No list names a service before it connects, so nothing could
            // finish an attempt this tile left behind.
            cancelOnLeave
            mark={<LinkMark />}
            onRefresh={refreshInBackground}
            onFlash={onFlash}
          />
        </span>
      </div>,
    );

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

  // The loading grids draw as many tiles as each list last held.
  const listed = !loading && !error;
  const skeletonLists = {
    attention: useRememberedCount(
      "connections.attention",
      listed ? connectedKinds.length - workingKinds.length : undefined,
      0,
    ),
    connected: useRememberedCount(
      "connections.connected",
      listed ? workingKinds.length : undefined,
      2,
    ),
    available: useRememberedCount(
      "connections.available",
      listed
        ? kinds.filter((kind) => kind.accounts.length === 0 && kind.origin === "rome").length +
            (addByUrl ? 1 : 0)
        : undefined,
      8,
    ),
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
          <div ref={grids} className="flex flex-col gap-5" hidden={paneTile !== null}>
            <div className="relative w-full">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle-foreground"
                aria-hidden
              />
              <Input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  // Escape clears, but not mid-IME-composition, where it cancels
                  // the candidate buffer instead.
                  if (event.key === "Escape" && !isImeCompositionEvent(event)) setQuery("");
                }}
                placeholder={t("connections.search.placeholder")}
                aria-label={t("connections.search.placeholder")}
                className="h-9 pl-8 pr-8"
              />
              {query ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => setQuery("")}
                  aria-label={t("connections.search.clear")}
                  title={t("connections.search.clear")}
                  className="absolute inset-y-0 right-2 my-auto text-subtle-foreground hover:bg-surface-muted hover:text-foreground dark:hover:bg-surface-muted"
                >
                  <X className="size-3.5" aria-hidden />
                </Button>
              ) : null}
            </div>
            {loading ? (
              <ConnectionsSkeleton label={t("connections.loading")} lists={skeletonLists} />
            ) : null}
            {!loading && nothingMatches ? (
              <p className="rounded-8 border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">
                {t("connections.search.noMatch.all", { query: query.trim() })}
              </p>
            ) : null}
            {!loading && shownAttention.length > 0 ? (
              <section className="flex flex-col gap-2" aria-labelledby="attention-heading">
                <h3 id="attention-heading" className="text-section text-foreground">
                  {t("connections.sections.attention")}
                </h3>
                <ListCollection className={TILE_GRID}>
                  {shownAttention.map(renderTile)}
                </ListCollection>
              </section>
            ) : null}
            {!loading && shownConnected.length > 0 ? (
              <section className="flex flex-col gap-2" aria-labelledby="connected-heading">
                <h3 id="connected-heading" className="text-section text-foreground">
                  {t("connections.sections.connected", { count: workingKinds.length })}
                </h3>
                <ListCollection className={TILE_GRID}>
                  {shownConnected.map(renderTile)}
                </ListCollection>
              </section>
            ) : null}
            {!loading && (shownAvailable.length > 0 || showMore || addByUrl) ? (
              <section className="flex flex-col gap-2" aria-labelledby="add-heading">
                <h3 id="add-heading" className="text-section text-foreground">
                  {t("connections.sections.add")}
                </h3>
                {shownAvailable.length > 0 || addByUrl ? (
                  <ListCollection className={TILE_GRID}>
                    {shownAvailable.map(renderTile)}
                    {addByUrl ? addByUrlTile(addByUrl.start) : null}
                  </ListCollection>
                ) : null}
                {showMore ? (
                  <MoreServices
                    // A search shows its matches, so it has nothing to open.
                    open={needle !== "" || moreOpen}
                    onToggle={needle ? undefined : () => setMoreOpen((open) => !open)}
                  >
                    <ListCollection className={TILE_GRID}>
                      {shownMore.map(renderTile)}
                    </ListCollection>
                  </MoreServices>
                ) : null}
              </section>
            ) : null}
          </div>
        )}

        {selected ? (
          <KindDetailPane
            // Each opens fresh, never mid-confirmation.
            key={viewRoute(selected)}
            view={selected}
            connections={connections}
            backLabel={t("tabs.Connections")}
            onClose={() => select(null)}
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

/** The services Rome reaches through Composio, at the end of the Add list
 *  behind a button that shows and hides them. Without `onToggle` there is no
 *  button and the services stay as `open` says. */
function MoreServices({
  open,
  onToggle,
  children,
}: {
  open: boolean;
  onToggle?: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const panelId = useId();
  return (
    <>
      {open ? (
        <div
          id={panelId}
          role="region"
          aria-label={t("connections.composioServices.more")}
          className="flex flex-col gap-2"
        >
          {children}
        </div>
      ) : null}
      {onToggle ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          className="self-start text-muted-foreground"
        >
          {t(open ? "connections.composioServices.fewer" : "connections.composioServices.more")}
          <ChevronDown
            data-icon="inline-end"
            className={open ? "rotate-180 transition-transform" : "transition-transform"}
            aria-hidden
          />
        </Button>
      ) : null}
    </>
  );
}

/** The three lists while they load: each heading over its grid of tiles. */
function ConnectionsSkeleton({
  label,
  lists,
}: {
  label: string;
  lists: { attention: number; connected: number; available: number };
}) {
  return (
    <div className="flex flex-col gap-5" role="status" aria-label={label}>
      {Object.entries(lists).map(([list, tiles]) =>
        tiles > 0 ? (
          <div key={list} className="flex flex-col gap-2">
            <div className="text-section">
              <Skeleton className="inline-block h-3.5 w-32 align-middle" />
            </div>
            <div className={TILE_GRID}>
              {Array.from({ length: tiles }, (_, index) => (
                <Skeleton key={index} className="h-16 rounded-[var(--control-r-md)]" />
              ))}
            </div>
          </div>
        ) : null,
      )}
    </div>
  );
}
