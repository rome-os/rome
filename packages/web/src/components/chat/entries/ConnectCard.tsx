import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, type NavigateFunction, useNavigate } from "react-router-dom";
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
import { isElectronShell } from "@/lib/electron-shell";
import { type PlatformPage, reservePlatformPage } from "@/lib/external-page";

/**
 * The Mac app's system browser is not signed in to this Rome, so there a page
 * of this Rome's own, such as Settings, opens in the app over the chat.
 */
function openingOwnPagesHere(page: PlatformPage, navigate: NavigateFunction): PlatformPage {
  return {
    go: (url) => {
      const link = new URL(url, window.location.origin);
      if (link.origin === window.location.origin) navigate(`${link.pathname}${link.search}`);
      else page.go(url);
    },
    close: () => page.close(),
  };
}

type Phase =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "connected" }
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
  const navigate = useNavigate();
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
  const workingNow =
    isFetchedAfterMount && !isError && connectorOf(connectors, service)?.state === "working";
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
    const tab = isElectronShell() ? openingOwnPagesHere(page, navigate) : page;
    setPhase({ kind: "connecting" });
    // Rome tells the chat itself of a connect its own start link carried the chat on.
    const connectedNow = (romeTells = false) => {
      setPhase({ kind: "connected" });
      void refreshConciergeConnectors(queryClient);
      if (chatId && !romeTells && !told.current) {
        told.current = true;
        void notifyServiceConnected(chatId, service);
      }
    };
    try {
      const fresh = await readConnector(service);
      if (controller.signal.aborted) return;
      if (!fresh) {
        tab.close();
        setPhase({ kind: "failed", reason: t("concierge.connect.checkFailed") });
        return;
      }
      if (fresh.state === "working") {
        tab.close();
        connectedNow();
        return;
      }
      const started = await startConnect(
        fresh.connect ?? { kind: "dashboard" },
        tab,
        controller.signal,
        chatId,
      );
      const connected =
        started.kind === "connected" || (await waitForService(service, controller.signal));
      if (controller.signal.aborted) return;
      if (!connected) {
        setPhase({ kind: "failed", reason: null });
        return;
      }
      connectedNow(started.kind === "waiting" && started.romeTells === true);
    } catch (err) {
      tab.close();
      if (controller.signal.aborted) return;
      setPhase({ kind: "failed", reason: err instanceof Error ? err.message : String(err) });
    }
  }, [service, chatId, t, queryClient, navigate]);

  const unavailable =
    connect.kind === "rome_oauth" && (!connect.available || !connect.url)
      ? (connect.unavailableReason ?? t("concierge.connect.unavailable"))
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
        ) : null}
      </div>
      {connected ? (
        <span className="flex h-[var(--control-h-sm)] shrink-0 items-center gap-1 text-ui text-muted-foreground">
          <Check className="size-4" aria-hidden />
          {t("concierge.connect.connected")}
        </span>
      ) : unavailable || phase.kind === "blocked" ? (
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
      ) : (
        <Button size="sm" className="shrink-0" onClick={() => void start()}>
          {phase.kind === "failed" ? t("concierge.connect.retry") : t("concierge.connect.action")}
        </Button>
      )}
    </div>
  );
}
