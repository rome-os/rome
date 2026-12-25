import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import type { ConciergeConnectEntry } from "@rome/api-types/concierge";
import { Spinner } from "@rome-os/ui/spinner";
import { ConnectorIcon } from "@/components/brand-icons/connector-icon";
import { Button } from "@/components/ui/button";
import {
  conciergeConnectorsQuery,
  connectorOf,
  refreshConciergeConnectors,
} from "@/hooks/use-concierge-connectors";
import {
  notifyServiceConnected,
  readConnector,
  SETTINGS_CONNECTIONS_PATH,
  startConnect,
  waitForService,
} from "@/lib/connect-card";
import { reservePlatformPage } from "@/lib/external-page";
import { TileConnect } from "@/components/connections/tile-connect";

type Phase =
  | { kind: "idle" }
  | { kind: "connecting" }
  /** `note`: a step after connecting that failed, such as adding the bot to a server. */
  | { kind: "connected"; note?: string }
  /** The browser would not open a tab, so nothing was started. */
  | { kind: "blocked" }
  | { kind: "failed"; reason: string | null };

/**
 * A card the Concierge shows to connect a service: its name and one button that
 * starts the connection. The entry saved in the card only draws it: a click
 * reads the connector list again and acts on the service's entry as it is then,
 * since the saved one may be stale (a sign-in done since must not be undone by
 * a second one). The card then watches that list, shows Connected when the
 * service works, and tells the Concierge in `chatId` so it goes on without the
 * guardian typing. A service that works when the card opens shows Connected and
 * tells nobody, since an old card in the history must not wake the Concierge
 * again. When the browser blocks the tab the flow needs, nothing is started and
 * the card points to Settings.
 */
export function ConnectCard({
  service,
  label,
  icon,
  iconUrl,
  iconDarkUrl,
  connect,
  chatId,
}: {
  service: string;
  label: string;
  icon?: string | null;
  /** The mark's URLs; a card stored before they existed has none. */
  iconUrl?: string | null;
  iconDarkUrl?: string;
  connect: ConciergeConnectEntry;
  chatId: string;
}) {
  const { t } = useTranslation("chat");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const run = useRef<AbortController | null>(null);
  const told = useRef(false);

  const queryClient = useQueryClient();
  // The cached list may be from before a disconnect, so a card reads it again as
  // it opens (cards opening together share the read) and goes by that read only.
  // A failed read keeps the cached list, so it does not count.
  const {
    data: connectors,
    isFetchedAfterMount,
    isError,
    isFetching,
  } = useQuery({
    ...conciergeConnectorsQuery,
    refetchOnMount: "always",
  });
  const drawnFor = connect.kind === "composio" ? "composio" : "connection";
  // The card stays with the provider it was drawn for, unless the list now
  // offers the service by the other one only; a click and its wait go by the
  // provider shown.
  const row = connectorOf(connectors, service, drawnFor) ?? connectorOf(connectors, service);
  const origin = row?.origin ?? drawnFor;
  // A setup runs only from a list read now, never from the stored card.
  // Once read, a later failed read (another card opening) keeps the last list,
  // so a form being filled in stays open.
  const readOnce = useRef(false);
  if (isFetchedAfterMount && !isError) readOnce.current = true;
  const readNow = readOnce.current;
  const workingNow = readNow && row?.state === "working";
  const connected = phase.kind === "connected" || (phase.kind === "idle" && workingNow);
  // Until that read lands, no button: most cards in a chat's history work, and a
  // click on an old one would wake the Concierge.
  const checking = phase.kind === "idle" && !isFetchedAfterMount && isFetching;
  useEffect(() => () => run.current?.abort(), []);

  const start = useCallback(async () => {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    // Opened on the click, before any request, so the browser does not take it for a pop-up.
    const page = reservePlatformPage();
    if (!page) {
      setPhase({ kind: "blocked" });
      return;
    }
    const tab = page;
    setPhase({ kind: "connecting" });
    const connectedNow = () => {
      setPhase({ kind: "connected" });
      void refreshConciergeConnectors(queryClient);
      if (chatId && !told.current) {
        told.current = true;
        void notifyServiceConnected(chatId, service);
      }
    };
    try {
      const fresh = await readConnector(service, origin);
      if (controller.signal.aborted) return;
      if (!fresh) {
        tab.close();
        setPhase({ kind: "failed", reason: t("concierge.connect.checkFailed") });
        return;
      }
      // A card drawn before the list could be read: the fresh entry runs its
      // setup in the card, which draws it once the list reads again.
      if (fresh.connect && fresh.connect.kind !== "composio" && fresh.connect.start) {
        tab.close();
        setPhase({ kind: "idle" });
        void refreshConciergeConnectors(queryClient);
        return;
      }
      if (fresh.state === "working") {
        tab.close();
        connectedNow();
        return;
      }
      const started = await startConnect(fresh.connect ?? { kind: "dashboard" }, tab);
      const connected =
        started.kind === "connected" || (await waitForService(service, controller.signal, origin));
      if (controller.signal.aborted) return;
      if (!connected) {
        setPhase({ kind: "failed", reason: null });
        return;
      }
      connectedNow();
    } catch (err) {
      tab.close();
      if (controller.signal.aborted) return;
      setPhase({ kind: "failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }, [service, origin, chatId, t, queryClient]);

  // A start with no setup behind it (Shopify's install page) is watched by the
  // list, and the card tells the chat, as Rome cannot. A reconnect watches its
  // own account, as another one may stay broken.
  const connectionId = row?.connectionId;
  const watchHandOff = useCallback(async () => {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    setPhase({ kind: "connecting" });
    const connected = await waitForService(service, controller.signal, origin, connectionId);
    if (controller.signal.aborted) return;
    if (!connected) {
      setPhase({ kind: "failed", reason: null });
      return;
    }
    setPhase({ kind: "connected" });
    void refreshConciergeConnectors(queryClient);
    if (chatId && !told.current) {
      told.current = true;
      void notifyServiceConnected(chatId, service);
    }
  }, [service, origin, connectionId, chatId, queryClient]);

  // A Rome connection runs its setup here, as Settings does; Rome tells the
  // chat itself once it connects. An entry with no setup to run goes to Settings.
  const live = readNow ? row?.connect : undefined;
  const entry = live ?? connect;
  const settingsOnly = !checking && !!live && live.kind !== "composio" && !live.start;
  const setupStart = live && live.kind !== "composio" ? live.start : undefined;
  // A Rome account that lost its access, named so the guardian knows which.
  const again = readNow && row?.origin === "connection" && row.state === "broken";
  const unavailable =
    entry.kind === "rome_oauth" && !entry.available
      ? (entry.unavailableReason ?? t("concierge.connect.unavailable"))
      : null;

  return (
    <div className="flex w-full max-w-md items-center gap-3 rounded-16 border border-border bg-surface px-3 py-2">
      <ConnectorIcon icon={icon} iconUrl={iconUrl} iconDarkUrl={iconDarkUrl} label={label} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui text-foreground">{label}</span>
        {unavailable ? (
          <span className="text-aux text-muted-foreground">{unavailable}</span>
        ) : phase.kind === "blocked" ? (
          <span className="text-aux text-destructive">{t("concierge.connect.blocked")}</span>
        ) : phase.kind === "failed" ? (
          <span className="text-aux text-destructive">
            {phase.reason ?? t("concierge.connect.notConnected")}
          </span>
        ) : phase.kind === "connected" && phase.note ? (
          <span className="text-aux text-destructive">{phase.note}</span>
        ) : again && !connected && row?.account ? (
          <span className="truncate text-aux text-muted-foreground">{row.account}</span>
        ) : null}
        {service === "shopify" && !connected && !checking ? (
          <span className="text-aux text-muted-foreground">
            {t("settings:connections.oauth.shopify.inReview")}
          </span>
        ) : null}
      </div>
      {connected ? (
        <span className="flex h-[var(--control-h-sm)] shrink-0 items-center gap-1 text-ui text-muted-foreground">
          <Check className="size-4" aria-hidden />
          {t("concierge.connect.connected")}
        </span>
      ) : unavailable || phase.kind === "blocked" || settingsOnly ? (
        <Button asChild variant="ghost" size="sm" className="shrink-0">
          <Link to={SETTINGS_CONNECTIONS_PATH}>{t("concierge.connect.settings")}</Link>
        </Button>
      ) : phase.kind === "connecting" ? (
        <span className="flex h-[var(--control-h-sm)] shrink-0 items-center gap-2 text-ui text-muted-foreground">
          <Spinner size="sm" />
          {t("concierge.connect.connecting")}
        </span>
      ) : checking ? (
        <span className="flex h-[var(--control-h-sm)] shrink-0 items-center text-muted-foreground">
          <Spinner size="sm" />
        </span>
      ) : setupStart ? (
        // A new attempt clears the last one's failure.
        <span
          className="contents"
          onClickCapture={() => {
            if (phase.kind === "failed") setPhase({ kind: "idle" });
          }}
        >
          <TileConnect
            service={service}
            name={label}
            start={setupStart}
            again={again}
            chatId={chatId}
            label={
              phase.kind === "failed"
                ? t("concierge.connect.retry")
                : again
                  ? undefined
                  : t("concierge.connect.action")
            }
            onConnected={({ insteadOf }) => {
              // Another account was reached, so the one the card is for is as it was.
              setPhase({ kind: insteadOf ? "idle" : "connected" });
              void refreshConciergeConnectors(queryClient);
            }}
            onRefresh={() => void watchHandOff()}
            onFlash={(reason) =>
              setPhase((now) =>
                now.kind === "connected" ? { ...now, note: reason } : { kind: "failed", reason },
              )
            }
          />
        </span>
      ) : (
        <Button size="sm" className="shrink-0" onClick={() => void start()}>
          {phase.kind === "failed" ? t("concierge.connect.retry") : t("concierge.connect.action")}
        </Button>
      )}
    </div>
  );
}
