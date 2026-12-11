import { Measure, Section } from "@rome-os/ui/page";
import { ListCollection } from "@rome-os/ui/layout-list";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, CircleAlert, RefreshCw, Search, Unplug, X } from "lucide-react";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionDetailBody } from "@/components/ConnectionDetail";
import {
  ComposioAccountBanner,
  useComposioReturnNotice,
} from "@/components/connections/composio-services";
import { DetailPane } from "@/components/connections/detail-pane";
import { AccountFix, KindBadge, KindDetailPane } from "@/components/connections/kind-detail";
import { TileConnect } from "@/components/connections/tile-connect";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState, EmptyStateIcon, EmptyStateTitle } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { slotCardCopy } from "@/lib/connection-capability-copy";
import {
  accountLine,
  composioCard,
  resolveRoute,
  slotKeyOf,
  sortKinds,
  viewRoute,
} from "@/lib/connection-cards";
import { connectionStatus, StatusDot, StatusIndicator } from "@/lib/connection-status";
import { isImeCompositionEvent } from "@rome-os/ui/keyboard-submit";
import type { Account, ApiConnection, ConnectionsView, Kind } from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";

const TILE_GRID = "grid gap-2 sm:grid-cols-2";
/** A tile that is itself a button: a kind of several accounts. */
const CARD = "h-auto w-full bg-surface p-3 text-left hover:bg-accent";
/** A tile that holds actions of its own (Connect, Reconnect, a setting), so
 *  is not itself a button. Its name opens the detail from anywhere on it but
 *  its own actions (`TILE_ACTIONS`), and it darkens as a card does only while
 *  the pointer is on the name, so an action never looks like it opens the
 *  detail. */
const ACTION_TILE =
  "relative flex min-h-[var(--control-h-md)] w-full items-center justify-between gap-3 rounded-[var(--control-r-md)] border border-border bg-surface p-3 transition-colors has-[>button:hover]:bg-accent";
/** Stretches a tile's name button over the whole tile. */
const TILE_NAME = "flex min-w-0 flex-1 items-center gap-3 text-left after:absolute after:inset-0";
/** Keeps a tile's own actions above its stretched name. */
const TILE_ACTIONS = "relative z-10 flex shrink-0 items-center";
/** A full-width row under a tile's name, lined up with the name's text. */
const TILE_BELOW = "relative z-10 basis-full pl-12";
/** The route of the Composio account's own detail. */
const COMPOSIO_ROUTE = "composio";

/**
 * The Connections tab: a search box, then three grids of tiles, Needs
 * attention, Connected and Add, one tile per kind of connection as core
 * lists it (`kinds`), in the status core gives it.
 *
 * A kind of one account shows that account on its tile, with its fix there:
 * Reconnect, or each setting it needs. A kind of several accounts shows only
 * its name, with a dot while one of them needs the guardian; its detail lists
 * them. A kind with no account sits under Add with its Connect. Composio's
 * kinds sit below Rome's own in More services, closed until the guardian
 * opens it, led by the Composio account they all connect through.
 *
 * Search matches names in every list, and also what a kind with no account
 * does, which its detail states. A search shows its matches in More services
 * whether or not the guardian opened it.
 */
export function ConnectionsSection({
  kinds,
  connections,
  composio,
  loading,
  error,
  onRefresh,
  onFlash,
}: {
  kinds: Kind[];
  connections: ApiConnection[];
  composio: ComposioCliStatus | null;
  loading: boolean;
  error: string | null;
  /** Re-fetch `/api/connections` + the Composio status, after a load error or a
   *  ceremony. Resolves to the fresh lists, or null when the fetch failed. A
   *  background refresh keeps the lists on screen while it loads. */
  onRefresh: (backgroundRefresh?: boolean) => Promise<ConnectionsView | null>;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const sorted = sortKinds(kinds);

  // Which detail is open (null = closed): a kind, one account of a kind of
  // several, or the Composio account. Track the route, not the kind, so a
  // refresh with the pane open shows the LIVE kind.
  const [selectedRoute, setSelectedRoute] = useState<string | null>(null);
  // Mirrors `selectedRoute` for code that resumes after an await.
  const selectedRouteRef = useRef<string | null>(null);
  const select = (route: string | null) => {
    selectedRouteRef.current = route;
    setSelectedRoute(route);
  };
  const composioOpen = selectedRoute === COMPOSIO_ROUTE;
  const selected =
    selectedRoute !== null && !composioOpen
      ? resolveRoute(kinds, connections, selectedRoute)
      : null;

  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const describe = (kind: Kind): string => {
    if (kind.origin !== "rome") return "";
    const bullet = slotCardCopy(kind.kind, { key: slotKeyOf(kind.kind), identity: null }, false)
      .bullets[0];
    return bullet ? t(bullet.key, bullet.params) : "";
  };
  // A kind's name includes its accounts' and its other ways'.
  const matches = (kind: Kind, withDescription: boolean) =>
    !needle ||
    [
      kind.name,
      ...kind.accounts.flatMap((account) => [account.name, account.handle]),
      ...(kind.otherWays ?? []).map((way) => way.name),
      withDescription ? describe(kind) : null,
    ]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase()
      .includes(needle);

  const composioInstalled = composio?.installed === true;
  const composioSignedIn = composioInstalled && composio?.loggedIn === true;
  useComposioReturnNotice(
    (slug) => kinds.find((kind) => kind.kind === `composio:${slug}`)?.name,
    !loading,
    () => void onRefresh(true),
  );

  const connectedKinds = sorted.filter((kind) => kind.accounts.length > 0);
  const needsAttention = (kind: Kind) => kind.status !== null && kind.status.state !== "working";
  const workingKinds = connectedKinds.filter((kind) => !needsAttention(kind));
  const shownAttention = connectedKinds.filter(
    (kind) => needsAttention(kind) && matches(kind, false),
  );
  const shownConnected = workingKinds.filter((kind) => matches(kind, false));
  const shownAvailable = sorted.filter(
    (kind) => kind.accounts.length === 0 && kind.origin === "rome" && matches(kind, true),
  );
  const moreKinds = sorted.filter(
    (kind) => kind.accounts.length === 0 && kind.origin === "composio",
  );
  const shownMore = moreKinds.filter((kind) => matches(kind, true));
  // More services shows wherever Composio is installed or offers a kind, and
  // during a search only for a match: a kind in it, or Composio itself.
  const showMore =
    (composioInstalled || moreKinds.length > 0) &&
    (!needle || shownMore.length > 0 || "composio".includes(needle));
  const [moreOpen, setMoreOpen] = useState(false);
  const nothingMatches =
    needle !== "" &&
    !showMore &&
    shownAttention.length === 0 &&
    shownConnected.length === 0 &&
    shownAvailable.length === 0;

  // The tile the open pane belongs to: its kind's, for an account too.
  const paneTile = selected ? selected.kind.kind : composioOpen ? COMPOSIO_ROUTE : null;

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
  const actionTile = (kind: Kind, name: ReactNode, actions: ReactNode, below?: ReactNode) =>
    tileSlot(
      kind.kind,
      <div className={below ? `${ACTION_TILE} flex-wrap` : ACTION_TILE}>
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
        {below ? <div className={TILE_BELOW}>{below}</div> : null}
      </div>,
    );

  // One account: the account and its status, with its fix on the tile.
  const renderAccountTile = (kind: Kind, account: Account) => {
    const line = accountLine(account);
    const working = account.status.state === "working";
    // The settings to fix are links in a sentence, too long for the actions slot.
    const needsSetup = account.status.state === "needs-setup";
    const status = (
      <StatusIndicator status={connectionStatus(account.status)} className="text-aux" />
    );
    return actionTile(
      kind,
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-ui text-foreground">{kind.name}</span>
        {line ? <span className="truncate text-aux text-muted-foreground">{line}</span> : null}
        {working ? null : status}
      </span>,
      working ? (
        status
      ) : needsSetup ? null : (
        <AccountFix
          kind={kind}
          account={account}
          onRefresh={refreshInBackground}
          onFlash={onFlash}
        />
      ),
      needsSetup ? (
        <AccountFix
          kind={kind}
          account={account}
          onRefresh={refreshInBackground}
          onFlash={onFlash}
        />
      ) : null,
    );
  };

  // Several accounts: only the kind's name, and a dot while one of them needs
  // the guardian. Its detail lists them.
  const renderSeveralTile = (kind: Kind) => {
    const status = connectionStatus(kind.status);
    return tileSlot(
      kind.kind,
      <Button
        type="button"
        variant="outline"
        size="default"
        align="between"
        onClick={() => select(kind.kind)}
        className={CARD}
        aria-label={`Open ${kind.name}`}
      >
        <span className="flex min-w-0 items-center gap-3">
          <KindBadge kind={kind} />
          <span className="truncate text-ui text-foreground">{kind.name}</span>
        </span>
        {needsAttention(kind) ? (
          <span title={status.title} className="flex items-center">
            <StatusDot tone="attention" />
            <span className="sr-only">{status.label}</span>
          </span>
        ) : null}
      </Button>,
    );
  };

  const renderConnected = (kind: Kind) =>
    kind.accounts.length === 1
      ? renderAccountTile(kind, kind.accounts[0]!)
      : renderSeveralTile(kind);

  // No account: Connect on the tile, or why this host cannot.
  const renderAddTile = (kind: Kind) =>
    actionTile(
      kind,
      <span className="truncate text-ui text-foreground">{kind.name}</span>,
      kind.connect === null ? null : "start" in kind.connect ? (
        <TileConnect
          service={kind.kind}
          name={kind.name}
          start={kind.connect.start}
          onRefresh={refreshInBackground}
          onFlash={onFlash}
        />
      ) : (
        <StatusIndicator status={connectionStatus(null, kind.connect)} />
      ),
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

  return (
    <Measure className="space-y-6">
      <Section>
        {loading ? (
          <ConnectionsSkeleton label={t("connections.loading")} />
        ) : error ? (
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
        ) : kinds.length === 0 && !composioInstalled ? (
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
            {nothingMatches ? (
              <p className="rounded-8 border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">
                {t("connections.search.noMatch.all", { query: query.trim() })}
              </p>
            ) : null}
            {shownAttention.length > 0 ? (
              <section className="flex flex-col gap-2" aria-labelledby="attention-heading">
                <h3 id="attention-heading" className="text-section text-foreground">
                  {t("connections.sections.attention")}
                </h3>
                <ListCollection className={TILE_GRID}>
                  {shownAttention.map(renderConnected)}
                </ListCollection>
              </section>
            ) : null}
            {shownConnected.length > 0 ? (
              <section className="flex flex-col gap-2" aria-labelledby="connected-heading">
                <h3 id="connected-heading" className="text-section text-foreground">
                  {t("connections.sections.connected", { count: workingKinds.length })}
                </h3>
                <ListCollection className={TILE_GRID}>
                  {shownConnected.map(renderConnected)}
                </ListCollection>
              </section>
            ) : null}
            {shownAvailable.length > 0 || showMore ? (
              <section className="flex flex-col gap-2" aria-labelledby="add-heading">
                <h3 id="add-heading" className="text-section text-foreground">
                  {t("connections.sections.add")}
                </h3>
                {shownAvailable.length > 0 ? (
                  <ListCollection className={TILE_GRID}>
                    {shownAvailable.map(renderAddTile)}
                  </ListCollection>
                ) : null}
                {showMore ? (
                  <MoreServices
                    // A search shows its matches, so it has nothing to open.
                    open={needle !== "" || moreOpen}
                    onToggle={needle ? undefined : () => setMoreOpen((open) => !open)}
                  >
                    {composioInstalled
                      ? tileSlot(
                          COMPOSIO_ROUTE,
                          <ComposioAccountBanner
                            signedIn={composioSignedIn}
                            onOpen={() => select(COMPOSIO_ROUTE)}
                          />,
                        )
                      : null}
                    {shownMore.length > 0 ? (
                      <ListCollection className={TILE_GRID}>
                        {shownMore.map(renderAddTile)}
                      </ListCollection>
                    ) : null}
                  </MoreServices>
                ) : null}
              </section>
            ) : null}
          </div>
        )}

        {composioOpen ? (
          <DetailPane
            label="Composio"
            backLabel={t("tabs.Connections")}
            onClose={() => select(null)}
            mark={<ConnectionBrandBadge connection="composio" />}
            status={
              <StatusIndicator
                status={connectionStatus(composio?.loggedIn ? { state: "working" } : null)}
              />
            }
          >
            <ConnectionDetailBody
              card={composioCard(composio)}
              composio={composio}
              onRefresh={refreshInBackground}
              onFlash={onFlash}
            />
          </DetailPane>
        ) : selected ? (
          <KindDetailPane
            // Each opens fresh, never mid-confirmation.
            key={viewRoute(selected)}
            view={selected}
            connections={connections}
            composio={composio}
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

/** The loading lists, shaped like the loaded ones: the search box, then each
 *  list's heading over its grid of cards. */
function ConnectionsSkeleton({ label }: { label: string }) {
  return (
    <div className="flex flex-col gap-5" role="status" aria-label={label}>
      <Skeleton className="h-9 w-full" />
      {[6, 4].map((cards) => (
        <div key={cards} className="flex flex-col gap-2">
          <Skeleton className="h-5 w-32" />
          <div className={TILE_GRID}>
            {Array.from({ length: cards }, (_, index) => (
              <Skeleton key={index} className="h-13.5" />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
