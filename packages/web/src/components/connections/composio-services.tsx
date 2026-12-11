import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ComposioServiceBadge } from "@/components/brand-icons/composio-glyphs";
import { Button } from "@/components/ui/button";
import { DetailPane } from "@/components/connections/detail-pane";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@rome-os/ui/spinner";
import {
  COMPOSIO_ACCOUNTS_QUERY_KEY,
  COMPOSIO_CATALOG_QUERY_KEY,
  COMPOSIO_PROJECTS_QUERY_KEY,
  COMPOSIO_STATUS_QUERY_KEY,
  COMPOSIO_WEBHOOK_TARGET_QUERY_KEY,
  composioServiceRows,
  disconnectComposioService,
  fetchComposioAccounts,
  fetchComposioCatalog,
  fetchComposioProjects,
  fetchComposioWebhookStatus,
  fetchComposioWebhookTarget,
  registerComposioWebhook,
  selectComposioProject,
  startComposioConnect,
  type ComposioCatalogEntry,
  type ComposioServiceRow,
} from "@/lib/composio-services";
import { StatusIndicator, type ConnectionStatus } from "@/lib/connection-status";
import { useConciergeName } from "@/hooks/use-concierge";

/**
 * The Composio services as Settings › Connections rows. The catalog loads once
 * Composio is installed, or alongside the Composio status while that is still
 * unknown (`installed: null`), so the rows do not wait for one more round
 * trip. The connected accounts load only while signed in, since the Connector
 * API refuses to list them otherwise. Signed out, every catalog service is
 * available and none is connected.
 *
 * `pending` is true while rows Composio will add are still loading, so the
 * page can show its lists once, whole.
 */
export function useComposioServices({
  installed,
  signedIn,
}: {
  installed: boolean | null;
  signedIn: boolean;
}) {
  const catalog = useQuery({
    queryKey: COMPOSIO_CATALOG_QUERY_KEY,
    queryFn: fetchComposioCatalog,
    enabled: installed !== false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const accounts = useQuery({
    queryKey: COMPOSIO_ACCOUNTS_QUERY_KEY,
    queryFn: fetchComposioAccounts,
    enabled: installed === true && signedIn,
    // A connection finished in another tab must show when the guardian comes
    // back, however soon, so focus always refetches.
    staleTime: 0,
  });
  // The catalog says which toolkits Rome manages, so no row shows before it
  // loads: an account read without it could be a bridged GitHub one. Signed
  // in, the accounts must load too, or a connected service would pass for an
  // available one.
  const rows =
    installed === true && catalog.data && (!signedIn || accounts.data)
      ? composioServiceRows(catalog.data, signedIn ? (accounts.data ?? []) : [])
      : { connected: [], available: [] };
  useConnectReturnNotice(catalog.data, catalog.data !== undefined || catalog.isError);
  return {
    rows,
    pending:
      (installed !== false && catalog.isPending) ||
      (installed === true && signedIn && accounts.isPending),
    error: catalog.error ?? (signedIn ? accounts.error : null),
    retry: () => {
      void catalog.refetch();
      if (signedIn) void accounts.refetch();
    },
  };
}

/**
 * The Connector's OAuth callback sends the authorize tab back here with
 * `?connector=<slug>&status=<status>`. Says whether the connect finished, once
 * the catalog can name the service, then drops just those params so a reload
 * does not say it again.
 */
function useConnectReturnNotice(catalog: ComposioCatalogEntry[] | undefined, settled: boolean) {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const slug = params.get("connector");
  const status = params.get("status");
  useEffect(() => {
    if (!slug || !settled) return;
    const name = catalog?.find((entry) => entry.slug === slug.toLowerCase())?.name ?? slug;
    // One id per return, so a re-run of this effect cannot stack a second
    // toast. Only an active result reads as success: a declined or failed
    // round trip must not.
    const id = `composio-return-${slug}`;
    if ((status ?? "").toUpperCase() === "ACTIVE") {
      toast.success(t("connections.composioServices.returnConnected", { name }), { id });
      void client.invalidateQueries({ queryKey: COMPOSIO_ACCOUNTS_QUERY_KEY });
    } else {
      toast.error(t("connections.composioServices.returnFailed", { name }), { id });
    }
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("connector");
        next.delete("status");
        return next;
      },
      { replace: true },
    );
  }, [slug, status, catalog, settled, client, setParams, t]);
}

function rowStatus(row: ComposioServiceRow): ConnectionStatus {
  if (row.retired) {
    return {
      label: "Retired",
      tone: "attention",
      title: `Rome no longer uses this Composio account. Disconnect it, and connect ${row.name} in Settings instead.`,
    };
  }
  return row.needsAttention
    ? {
        label: "Broken",
        tone: "attention",
        title: "The platform stopped accepting Rome's access. Reconnect it.",
      }
    : { label: "Working", tone: "success" };
}

/** Starts a Composio OAuth in a new tab. */
export function useComposioConnect(onFlash: (message: string) => void) {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const connect = async (row: ComposioServiceRow) => {
    setBusySlug(row.slug);
    try {
      const result = await startComposioConnect(row.slug);
      if (result.alreadyConnected) {
        await client.invalidateQueries({ queryKey: COMPOSIO_ACCOUNTS_QUERY_KEY });
        toast(t("connections.composioServices.alreadyConnected", { name: row.name }));
      } else if (result.authorizationUrl) {
        const url = result.authorizationUrl;
        window.open(url, "_blank", "noopener,noreferrer");
        // The tab opens after the request returns, which a strict popup blocker
        // (iOS Safari) can refuse, and `noopener` hides whether it did. The
        // action opens it again from a click of its own.
        // It stays until closed: a blocked tab may be noticed only later.
        toast(t("connections.composioServices.authorize", { name: row.name }), {
          duration: Number.POSITIVE_INFINITY,
          closeButton: true,
          action: {
            label: t("connections.composioServices.openTab"),
            onClick: () => window.open(url, "_blank", "noopener,noreferrer"),
          },
        });
      } else {
        onFlash(t("connections.composioServices.connectFailed"));
      }
    } catch (err) {
      onFlash(err instanceof Error ? err.message : String(err));
    } finally {
      setBusySlug(null);
    }
  };
  return { connect, busySlug };
}

/** A Composio service in the Connections grids. `row` sits in Connected and
 *  shows its status; `tile` sits in Add, names the service, and starts its
 *  connect. The scope is what a search matches and what the
 *  tile's title shows on hover. */
export function ComposioServiceRowButton({
  row,
  connected,
  disabled,
  busy,
  onClick,
  variant = "row",
}: {
  row: ComposioServiceRow;
  connected: boolean;
  disabled: boolean;
  busy: boolean;
  onClick: () => void;
  variant?: "row" | "tile";
}) {
  const { t } = useTranslation("settings");
  // Signed out of Composio, a tile only names the service: the sign-in above
  // the tiles is the one thing to do.
  if (variant === "tile" && disabled) {
    return (
      <div
        // What the service does, which a search also matches.
        title={row.scope || undefined}
        className="flex w-full items-center gap-3 rounded-[var(--control-r-md)] border border-border bg-surface p-3 text-left"
      >
        <ComposioServiceBadge glyph={row.glyph} />
        <span className="truncate text-ui text-foreground">{row.name}</span>
      </div>
    );
  }
  if (variant === "tile") {
    return (
      <Button
        type="button"
        variant="outline"
        size="default"
        align="between"
        disabled={disabled || busy}
        onClick={onClick}
        title={row.scope || undefined}
        className="h-auto w-full bg-surface p-3 text-left hover:bg-accent"
        aria-label={`Connect ${row.name}`}
      >
        <span className="flex min-w-0 items-center gap-3">
          <ComposioServiceBadge glyph={row.glyph} />
          <span className="truncate text-ui text-foreground">{row.name}</span>
        </span>
        {busy ? (
          <Spinner size="sm" label={t("common.connecting")} />
        ) : (
          <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
      </Button>
    );
  }
  return (
    <Button
      type="button"
      variant="outline"
      size="default"
      align="between"
      disabled={disabled || busy}
      onClick={onClick}
      className="h-auto w-full bg-surface p-3 text-left hover:bg-accent"
      aria-label={`${connected ? "Open" : "Connect"} ${row.name}`}
    >
      <span className="flex min-w-0 items-center gap-3">
        <ComposioServiceBadge glyph={row.glyph} />
        <span className="truncate text-ui text-foreground">{row.name}</span>
      </span>
      {connected ? (
        <StatusIndicator status={rowStatus(row)} />
      ) : busy ? (
        <Spinner size="sm" label={t("common.connecting")} />
      ) : null}
    </Button>
  );
}

/** Leads the open More services group: the Composio account every service
 *  in it connects through. Signed out, it offers the sign-in; signed in, it
 *  opens the account. */
export function ComposioAccountBanner({
  signedIn,
  onOpen,
}: {
  signedIn: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-8 border border-border bg-surface-muted px-4 py-3 text-ui">
      <span>
        {t(
          signedIn
            ? "connections.composioServices.connectedVia"
            : "connections.composioServices.signInBanner",
        )}
      </span>
      <Button type="button" size="sm" variant={signedIn ? "outline" : "default"} onClick={onOpen}>
        {t(
          signedIn ? "connections.composioServices.manage" : "connections.composioServices.signIn",
        )}
      </Button>
    </div>
  );
}

/** A connected Composio service: what it lets Rome do, Reconnect when it is
 *  broken, and a confirmed Disconnect. */
export function ComposioServicePane({
  row,
  busy,
  onReconnect,
  onClose,
  onFlash,
}: {
  row: ComposioServiceRow | null;
  busy: boolean;
  onReconnect: (row: ComposioServiceRow) => void;
  onClose: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const disconnect = useMutation({
    mutationFn: (slug: string) => disconnectComposioService(slug),
    onSuccess: async (_, slug) => {
      await client.invalidateQueries({ queryKey: COMPOSIO_ACCOUNTS_QUERY_KEY });
      toast(t("connections.composioServices.disconnected", { name: row?.name ?? slug }));
      close();
    },
    onError: (err) => onFlash(err.message),
  });
  const close = () => {
    setConfirming(false);
    onClose();
  };

  return (
    row && (
      <DetailPane
        label={row.name}
        backLabel={t("tabs.Connections")}
        onClose={close}
        mark={<ComposioServiceBadge glyph={row.glyph} />}
        status={<StatusIndicator status={rowStatus(row)} />}
      >
        <div className="flex flex-col gap-4">
          <p className="text-ui text-muted-foreground">
            {t("connections.composioServices.viaLong")}
          </p>
          {row.scope && !row.retired ? (
            <div className="flex flex-col gap-1">
              <p className="text-aux text-muted-foreground">
                {t("connections.headings.connected")}
              </p>
              <p className="text-ui">{row.scope}</p>
            </div>
          ) : null}
          {confirming ? (
            <div className="flex flex-col gap-3 rounded-8 border border-border p-3">
              <p className="text-ui">
                {t("connections.composioServices.disconnectConfirm", { name: row.name })}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" onClick={() => setConfirming(false)}>
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={disconnect.isPending}
                  onClick={() => disconnect.mutate(row.slug)}
                >
                  {t("common.disconnect")}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {/* A working service has nothing to reconnect: Composio would
                  answer that it is already connected. */}
              {row.needsAttention && !row.retired ? (
                <Button type="button" disabled={busy} onClick={() => onReconnect(row)}>
                  {t("connections.composioServices.reconnect")}
                </Button>
              ) : null}
              <Button type="button" variant="outline" onClick={() => setConfirming(true)}>
                {t("common.disconnect")}
              </Button>
            </div>
          )}
        </div>
      </DetailPane>
    )
  );
}

/**
 * Whether connected services can deliver events (new email, new issue) to
 * Rome's routines. Signing in and connecting a service register the webhook
 * on their own; Set up again is the manual repair. A Composio project has one
 * webhook, so when another Rome on the same project registered last, events go
 * there and the row says so.
 */
export function ComposioWebhookRow({ onFlash }: { onFlash: (message: string) => void }) {
  const { t } = useTranslation("settings");
  const client = useQueryClient();
  const status = useQuery({
    queryKey: COMPOSIO_STATUS_QUERY_KEY,
    queryFn: fetchComposioWebhookStatus,
  });
  const target = useQuery({
    queryKey: COMPOSIO_WEBHOOK_TARGET_QUERY_KEY,
    queryFn: fetchComposioWebhookTarget,
  });
  const register = useMutation({
    mutationFn: registerComposioWebhook,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: COMPOSIO_STATUS_QUERY_KEY });
      await client.invalidateQueries({ queryKey: COMPOSIO_WEBHOOK_TARGET_QUERY_KEY });
      toast(t("connections.composioServices.webhook.done"));
    },
    onError: (err) => onFlash(err.message),
  });
  if (!status.data) return null;
  const { relayConfigured, webhookRegistered } = status.data;
  const state = !relayConfigured
    ? "unavailable"
    : target.data === "elsewhere"
      ? "elsewhere"
      : webhookRegistered
        ? "ready"
        : "notReady";
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-8 border border-border px-4 py-3">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-ui">{t("connections.composioServices.webhook.title")}</span>
        <StatusIndicator
          status={{
            label: t(`connections.composioServices.webhook.${state}`),
            tone: state === "ready" ? "success" : "attention",
          }}
        />
      </div>
      {relayConfigured ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={register.isPending}
          onClick={() => register.mutate()}
        >
          {t("connections.composioServices.webhook.setUp")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * The Composio project this Rome uses, and the others of the account, shown
 * only when the account has more than one. Each
 * Rome uses one project, so two Romes on one account each pick their own to
 * both receive events. Switching moves event delivery to the picked project;
 * connections stay with the project they were made in.
 */
export function ComposioProjectRow({ onFlash }: { onFlash: (message: string) => void }) {
  const { t } = useTranslation("settings");
  const conciergeName = useConciergeName();
  const client = useQueryClient();
  const [switched, setSwitched] = useState(false);
  const projects = useQuery({
    queryKey: COMPOSIO_PROJECTS_QUERY_KEY,
    queryFn: fetchComposioProjects,
  });
  const select = useMutation({
    mutationFn: selectComposioProject,
    onSuccess: async (result) => {
      setSwitched(true);
      if (result.webhookError) onFlash(result.webhookError);
      await Promise.all(
        [
          COMPOSIO_PROJECTS_QUERY_KEY,
          COMPOSIO_STATUS_QUERY_KEY,
          COMPOSIO_WEBHOOK_TARGET_QUERY_KEY,
          COMPOSIO_ACCOUNTS_QUERY_KEY,
        ].map((queryKey) => client.invalidateQueries({ queryKey })),
      );
    },
    onError: (err) => onFlash(err.message),
  });
  const items = projects.data?.fixed ? [] : (projects.data?.items ?? []);
  const selected = items.find((p) => p.selected);
  // Most accounts have one project, so there is nothing to pick and no row,
  // unless none of them is this Rome's: then the guardian picks one.
  if (items.length === 0 || (items.length < 2 && selected)) return null;
  return (
    <div className="flex flex-col gap-1 rounded-8 border border-border px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-ui">{t("connections.composioServices.project.title")}</span>
        <Select
          value={selected?.id}
          disabled={select.isPending}
          onValueChange={(id) => {
            if (id !== selected?.id) select.mutate(id);
          }}
        >
          <SelectTrigger size="sm" aria-label={t("connections.composioServices.project.label")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.isDefault
                  ? t("connections.composioServices.project.default", { name: project.name })
                  : project.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {switched ? (
        <p className="text-aux text-muted-foreground">
          {t("connections.composioServices.project.switched", { name: conciergeName })}
        </p>
      ) : null}
    </div>
  );
}
