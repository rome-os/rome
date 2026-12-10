import { Measure, Section } from "@rome-os/ui/page";
import { ListCollection } from "@rome-os/ui/layout-list";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, CircleAlert, RefreshCw, Search, Unplug, X } from "lucide-react";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import {
  ComposioAccountBanner,
  ComposioServicePane,
  ComposioServiceRowButton,
  useComposioConnect,
  useComposioServices,
} from "@/components/connections/composio-services";
import { ConnectionDetailPane } from "@/components/ConnectionDetail";
import { TileConnect } from "@/components/connections/tile-connect";
import { isElectronShell } from "@/lib/electron-shell";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState, EmptyStateIcon, EmptyStateTitle } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { slotCardCopy } from "@/lib/connection-capability-copy";
import {
  accountRoute,
  buildConnectionCards,
  cardAccounts,
  isConnectedCard,
  type ConnectionCard,
} from "@/lib/connection-cards";
import { connectionStatus, StatusIndicator } from "@/lib/connection-status";
import { isImeCompositionEvent } from "@rome-os/ui/keyboard-submit";
import type { ComposioServiceRow } from "@/lib/composio-services";
import type { ApiConnection } from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";

const TILE_GRID = "grid gap-2 sm:grid-cols-2";
/** One card in either grid: Connected and Add read as the same anatomy. */
const CARD = "h-auto w-full bg-surface p-3 text-left hover:bg-accent";
/** A tile under Add: not itself a button, since it holds its Connect. Its
 *  name opens the detail from anywhere on it but its own actions
 *  (`TILE_ACTIONS`), and it darkens as a card does only while the pointer is
 *  on the name, so an action never looks like it opens the detail. */
const ADD_TILE =
  "relative flex min-h-[var(--control-h-md)] w-full items-center justify-between gap-3 rounded-[var(--control-r-md)] border border-border bg-surface p-3 transition-colors has-[>button:hover]:bg-accent";
/** Stretches a tile's name button over the whole tile. */
const TILE_NAME = "flex min-w-0 flex-1 items-center gap-3 text-left after:absolute after:inset-0";
/** Keeps a tile's own actions above its stretched name. */
const TILE_ACTIONS = "relative z-10 flex shrink-0 items-center";
/** How long the first load waits for the Composio services before showing
 *  the lists without them. */
export const COMPOSIO_WAIT_MS = 3_000;

/**
 * The Connections tab: a search box, then three grids of the same cards,
 * Needs attention, Connected and Add.
 *
 * Needs attention and Connected list every service that gives Rome access,
 * Rome's own and Composio's, split by whether it needs the guardian; each card
 * shows its status and opens its detail as a pane in place of the grids.
 *
 * Add lists the rest of Rome's own services, each connecting in place
 * (`TileConnect`). The services Rome reaches through Composio sit below them
 * in More services, closed until the guardian opens it. It leads with the
 * Composio account they all connect through: its sign-in while signed out,
 * when the tiles only name the services, else a way to open the account.
 * A Composio service then starts its authorization in a new tab.
 *
 * Search matches names in every list, and also what an unconnected service
 * does, which its detail states. A search shows its matches in More services
 * whether or not the guardian opened it.
 */
export function ConnectionsSection({
  connections,
  composio,
  loading,
  error,
  onRefresh,
  onFlash,
}: {
  connections: ApiConnection[];
  composio: ComposioCliStatus | null;
  loading: boolean;
  error: string | null;
  /** Re-fetch `/api/connections` + the Composio status, after a load error or a
   *  ceremony. Resolves to the fresh list, or null when the fetch failed. A
   *  background refresh keeps the list on screen while it loads. */
  onRefresh: (backgroundRefresh?: boolean) => Promise<ApiConnection[] | null>;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const cards = buildConnectionCards(connections, composio);

  // Which card's detail pane is open (null = closed). Track the route, not
  // the card object, so a refresh with the pane open re-derives the LIVE card.
  const [selectedRoute, setSelectedRoute] = useState<string | null>(null);
  // Mirrors `selectedRoute` for code that resumes after an await.
  const selectedRouteRef = useRef<string | null>(null);
  const select = (route: string | null) => {
    selectedRouteRef.current = route;
    setSelectedRoute(route);
  };
  const selected = cards.find((card) => card.route === selectedRoute) ?? null;

  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const describe = (card: ConnectionCard): string => {
    const slot = card.slots[0];
    const bullet = slot
      ? slotCardCopy(card.service, slot, slot.identity !== null).bullets[0]
      : null;
    return bullet ? t(bullet.key, bullet.params) : "";
  };
  // A card's name includes the accounts folded under it ("Discord bot").
  const matches = (card: ConnectionCard, withDescription: boolean) =>
    !needle ||
    `${cardAccounts(card)
      .map((account) => account.label)
      .join(" ")} ${withDescription ? describe(card) : ""}`
      .toLocaleLowerCase()
      .includes(needle);
  // Amber means the guardian has something to do, except on a connection
  // that still works and retries by itself.
  const needsAttention = (card: ConnectionCard) => {
    const status = connectionStatus(card);
    return status.tone === "attention" && !status.selfRetrying;
  };

  // The services Rome reaches through Composio, from the Connector app.
  const composioInstalled = composio?.installed === true;
  const composioSignedIn = composioInstalled && composio?.loggedIn === true;
  const composioServices = useComposioServices({
    // Unknown while the first load runs, so the catalog loads alongside it.
    installed: loading ? null : composioInstalled,
    signedIn: composioSignedIn,
  });
  // The first load also waits for the Composio services, so the lists show
  // once, whole, instead of growing and reordering when they arrive. A slow
  // Composio waits only so long, and later loads keep the lists on screen.
  const [composioSettled, setComposioSettled] = useState(false);
  const [composioSlow, setComposioSlow] = useState(false);
  useEffect(() => {
    if (composioSettled) return;
    const timer = window.setTimeout(() => setComposioSlow(true), COMPOSIO_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [composioSettled]);
  if (!composioSettled && !loading && (!composioServices.pending || composioSlow)) {
    setComposioSettled(true);
  }
  const showSkeleton = loading || (!composioSettled && composioServices.pending);
  const { connect: connectComposio, busySlug } = useComposioConnect(onFlash);
  const [openService, setOpenService] = useState<string | null>(null);
  const matchesService = (row: ComposioServiceRow, withScope: boolean) =>
    !needle || `${row.name} ${withScope ? row.scope : ""}`.toLocaleLowerCase().includes(needle);

  // The Composio account is not a service Rome reaches, so it leads More
  // services instead of taking a card of its own.
  const connectedCards = cards.filter((card) => isConnectedCard(card) && card.kind !== "composio");
  const connectedServices = composioServices.rows.connected;
  const workingCards = connectedCards.filter((card) => !needsAttention(card));
  const workingServices = connectedServices.filter((row) => !row.needsAttention);
  const shownAttention: (ConnectionCard | ComposioServiceRow)[] = [
    ...connectedCards.filter((card) => needsAttention(card) && matches(card, false)),
    ...connectedServices.filter((row) => row.needsAttention && matchesService(row, false)),
  ];
  const shownConnected: (ConnectionCard | ComposioServiceRow)[] = [
    ...workingCards.filter((card) => matches(card, false)),
    ...workingServices.filter((row) => matchesService(row, false)),
  ];
  const shownAvailable = cards.filter(
    (card) => !isConnectedCard(card) && card.kind !== "composio" && matches(card, true),
  );
  const shownAvailableServices = composioServices.rows.available.filter((row) =>
    matchesService(row, true),
  );
  // More services shows wherever Composio is installed, and during a search
  // only for a match: a service in it, or Composio itself.
  const composioCard = cards.find((card) => card.kind === "composio");
  const showMore =
    composioInstalled &&
    (!needle ||
      shownAvailableServices.length > 0 ||
      (composioCard !== undefined && matches(composioCard, false)));
  const [moreOpen, setMoreOpen] = useState(false);
  const nothingMatches =
    needle !== "" &&
    !showMore &&
    shownAttention.length === 0 &&
    shownConnected.length === 0 &&
    shownAvailable.length === 0 &&
    shownAvailableServices.length === 0;

  const openRow = composioServices.rows.connected.find((row) => row.slug === openService) ?? null;
  const paneCard = selected ? selected.route : openRow ? `composio:${openRow.slug}` : null;

  // The open pane hides the grids, which drops the card's focus and scroll
  // position, so its card takes both back once the grids show again. The card
  // is looked up by id, since connecting from the pane moves it to Connected.
  const grids = useRef<HTMLDivElement>(null);
  const lastPaneCard = useRef<string | null>(null);
  useEffect(() => {
    const from = lastPaneCard.current;
    lastPaneCard.current = paneCard;
    if (paneCard !== null || from === null) return;
    const card = [...(grids.current?.querySelectorAll("[data-card]") ?? [])].find(
      (element) => element.getAttribute("data-card") === from,
    );
    card?.scrollIntoView?.({ block: "nearest" });
    card?.querySelector("button")?.focus({ preventScroll: true });
  }, [paneCard]);

  const cardSlot = (id: string, card: ReactNode) => (
    <div key={id} data-card={id} className="min-w-0">
      {card}
    </div>
  );

  const renderRow = (row: ConnectionCard | ComposioServiceRow) =>
    "route" in row
      ? cardSlot(
          row.route,
          <Button
            type="button"
            variant="outline"
            size="default"
            align="between"
            onClick={() => select(row.route)}
            className={CARD}
            aria-label={`Open ${row.label}`}
          >
            <span className="flex min-w-0 items-center gap-3">
              <ConnectionBrandBadge connection={row.service} />
              <span className="truncate text-ui text-foreground">{row.label}</span>
            </span>
            <StatusIndicator card={row} />
          </Button>,
        )
      : cardSlot(
          `composio:${row.slug}`,
          <ComposioServiceRowButton
            row={row}
            connected
            disabled={false}
            busy={false}
            onClick={() => setOpenService(row.slug)}
          />,
        );

  // A connection whose access the platform stopped accepting gives it again
  // from its tile. The rest of Needs attention opens its detail, as Connected
  // does: Shopify's Reconnect is its install page, and a Composio service
  // reconnects from its pane.
  const renderAttention = (row: ConnectionCard | ComposioServiceRow) => {
    const brokenOf = (card: ConnectionCard) =>
      card.slots.find((slot) => slot.state === "broken") ??
      // The card does not say which account is unknown, so only a card of
      // one account reconnects it from the tile.
      (card.accountUnknown && card.slots.length === 1 && card.slots[0]!.state === "working"
        ? card.slots[0]
        : undefined);
    // The account to give access again, the card's own or one folded under
    // it (an own Discord bot).
    const account =
      // A service the host cannot offer opens its detail, which says why.
      "route" in row && row.service !== "shopify" && row.connect?.available !== false
        ? cardAccounts(row).find((card) => brokenOf(card) !== undefined)
        : undefined;
    const broken = account ? brokenOf(account) : undefined;
    if (!account || !broken || !("route" in row)) return renderRow(row);
    return cardSlot(
      row.route,
      <div className={ADD_TILE}>
        <button
          type="button"
          onClick={() => select(row.route)}
          className={TILE_NAME}
          aria-label={`Open ${row.label}`}
        >
          <ConnectionBrandBadge connection={row.service} />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-ui text-foreground">{row.label}</span>
            <StatusIndicator card={row} className="text-aux" />
          </span>
        </button>
        <span className={TILE_ACTIONS}>
          <TileConnect
            card={account}
            slot={broken}
            again
            onRefresh={() => void onRefresh(true)}
            onFlash={onFlash}
          />
        </span>
      </div>,
    );
  };

  // Each tile under Add connects in place, except those `opensDetailToConnect`
  // names.
  const renderTile = (card: ConnectionCard) =>
    cardSlot(
      card.route,
      <div className={ADD_TILE}>
        {/* The name opens the detail, as it does in the other groups. */}
        <button
          type="button"
          onClick={() => select(card.route)}
          title={describe(card) || undefined}
          className={TILE_NAME}
          aria-label={`Open ${card.label}`}
        >
          <ConnectionBrandBadge connection={card.service} />
          <span className="truncate text-ui text-foreground">{card.label}</span>
        </button>
        <span className={TILE_ACTIONS}>
          {/* A service the host cannot offer says so instead of offering a connect. */}
          {card.connect?.available === false ? (
            <StatusIndicator card={card} />
          ) : opensDetailToConnect(card) ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => select(card.route)}
              aria-label={t("connections.connectService", { name: card.label })}
            >
              {t("common.connect")}
            </Button>
          ) : (
            <TileConnect card={card} onRefresh={() => void onRefresh(true)} onFlash={onFlash} />
          )}
        </span>
      </div>,
    );

  const renderServiceTile = (row: ComposioServiceRow) =>
    cardSlot(
      `composio:${row.slug}`,
      <ComposioServiceRowButton
        row={row}
        connected={false}
        variant="tile"
        disabled={!composioSignedIn}
        busy={busySlug === row.slug}
        onClick={() => void connectComposio(row)}
      />,
    );

  // A freshly added account has no card until the list refetches, so refetch
  // first and point the pane at it only once its card exists. Otherwise the
  // pane would close, then reopen by itself when a later poll lists it.
  // A pane the guardian closed, or moved to another card, during the add
  // stays where they left it.
  const openAccount = async (connectionId: string) => {
    const from = selectedRouteRef.current;
    const fresh = await onRefresh(true);
    const route = fresh && accountRoute(buildConnectionCards(fresh, composio), connectionId);
    if (!route) throw new Error(`Account ${connectionId} is not listed yet.`);
    if (from !== null && selectedRouteRef.current === from) select(route);
  };

  return (
    <Measure className="space-y-6">
      <Section>
        {showSkeleton ? (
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
        ) : cards.length === 0 ? (
          <EmptyState className="rounded-8 border border-dashed border-border bg-surface/50">
            <EmptyStateIcon>
              <Unplug aria-hidden />
            </EmptyStateIcon>
            <EmptyStateTitle>{t("connections.emptyTitle")}</EmptyStateTitle>
          </EmptyState>
        ) : (
          <div ref={grids} className="flex flex-col gap-5" hidden={paneCard !== null}>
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
            {composioInstalled && composioServices.error ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-8 border border-border px-4 py-3 text-ui text-muted-foreground">
                <span>{t("connections.composioServices.loadFailed")}</span>
                <Button type="button" variant="outline" size="sm" onClick={composioServices.retry}>
                  {t("page.retry")}
                </Button>
              </div>
            ) : null}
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
                  {shownAttention.map(renderAttention)}
                </ListCollection>
              </section>
            ) : null}
            {shownConnected.length > 0 ? (
              <section className="flex flex-col gap-2" aria-labelledby="connected-heading">
                <h3 id="connected-heading" className="text-section text-foreground">
                  {t("connections.sections.connected", {
                    count: workingCards.length + workingServices.length,
                  })}
                </h3>
                <ListCollection className={TILE_GRID}>
                  {shownConnected.map(renderRow)}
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
                    {shownAvailable.map(renderTile)}
                  </ListCollection>
                ) : null}
                {showMore ? (
                  <MoreServices
                    // A search shows its matches, so it has nothing to open.
                    open={needle !== "" || moreOpen}
                    onToggle={needle ? undefined : () => setMoreOpen((open) => !open)}
                  >
                    {cardSlot(
                      "composio",
                      <ComposioAccountBanner
                        signedIn={composioSignedIn}
                        onOpen={() => select("composio")}
                      />,
                    )}
                    {shownAvailableServices.length > 0 ? (
                      <ListCollection className={TILE_GRID}>
                        {shownAvailableServices.map(renderServiceTile)}
                      </ListCollection>
                    ) : null}
                  </MoreServices>
                ) : null}
              </section>
            ) : null}
          </div>
        )}

        {/* Keyed by service, so each opens fresh, never mid-confirmation. */}
        <ComposioServicePane
          key={openService ?? "none"}
          row={openRow}
          busy={busySlug !== null}
          onReconnect={(row) => void connectComposio(row)}
          onClose={() => setOpenService(null)}
          onFlash={onFlash}
        />
        {selected ? (
          <ConnectionDetailPane
            card={selected}
            backLabel={t("tabs.Connections")}
            composio={composio}
            onClose={() => select(null)}
            // In the background: a foreground refresh swaps the grids for a
            // loading skeleton, which would show above the pane.
            onRefresh={() => void onRefresh(true)}
            onFlash={onFlash}
            onOpenAccount={openAccount}
          />
        ) : null}
      </Section>
    </Measure>
  );
}

/** The services Rome reaches through Composio, under a row that opens and
 *  closes them. Without `onToggle` the row is a plain heading and the group
 *  stays as `open` says. */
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
  const label = t("connections.composioServices.more");
  return (
    // Set apart from Rome's own tiles above, as one list from the next.
    <div className="mt-3 flex flex-col gap-2">
      {onToggle ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          align="between"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={onToggle}
          // Lined up with the tiles, with no fill: the row reads as a heading
          // that opens, and open is not a selected state.
          className="w-full px-0 text-muted-foreground hover:bg-transparent hover:text-foreground aria-expanded:bg-transparent aria-expanded:text-muted-foreground aria-expanded:hover:text-foreground dark:hover:bg-transparent"
        >
          {label}
          <ChevronDown
            data-icon="inline-end"
            className={open ? "rotate-180 transition-transform" : "transition-transform"}
            aria-hidden
          />
        </Button>
      ) : (
        <h4 className="text-ui text-muted-foreground">{label}</h4>
      )}
      {open ? (
        <div id={panelId} className="flex flex-col gap-2">
          {children}
        </div>
      ) : null}
    </div>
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

/** Whether a tile's Connect opens the detail, which asks something first.
 *  Shopify offers two ways in, its install page or the guardian's own app. A
 *  card of several accounts (Telegram's bot and personal account) asks which
 *  one. A Discord bot of the guardian's own needs Discord's setup steps. In
 *  the desktop app, Rome's GitHub App goes on to its install page once
 *  connected, which only its detail does. */
function opensDetailToConnect(card: ConnectionCard): boolean {
  if (card.service === "shopify" || card.slots.length > 1) return true;
  // A Discord bot of the guardian's own works only after steps in Discord's
  // portal (Message Content Intent, the invite), which the dialog leaves out.
  if (card.service === "discord") return true;
  return card.service === "github_app" && isElectronShell();
}
