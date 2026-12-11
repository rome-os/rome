import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  COMPOSIO_PROJECTS_QUERY_KEY,
  COMPOSIO_STATUS_QUERY_KEY,
  COMPOSIO_WEBHOOK_TARGET_QUERY_KEY,
  fetchComposioProjects,
  fetchComposioWebhookStatus,
  fetchComposioWebhookTarget,
  registerComposioWebhook,
  selectComposioProject,
} from "@/lib/composio-services";
import { StatusIndicator } from "@/lib/connection-status";
import { useConciergeName } from "@/hooks/use-concierge";

/**
 * The Connector's OAuth callback sends the authorize tab back here with
 * `?connector=<slug>&status=<status>`. Says whether the connect finished,
 * naming the service by `nameOf` once the list is loaded, then drops just
 * those params so a reload does not say it again.
 */
export function useComposioReturnNotice(
  nameOf: (slug: string) => string | undefined,
  settled: boolean,
  onRefresh: () => void,
) {
  const { t } = useTranslation("settings");
  const [params, setParams] = useSearchParams();
  const slug = params.get("connector");
  const status = params.get("status");
  useEffect(() => {
    if (!slug || !settled) return;
    const name = nameOf(slug.toLowerCase()) ?? slug;
    // One id per return, so a re-run of this effect cannot stack a second
    // toast. Only an active result reads as success: a declined or failed
    // round trip must not.
    const id = `composio-return-${slug}`;
    if ((status ?? "").toUpperCase() === "ACTIVE") {
      toast.success(t("connections.composioServices.returnConnected", { name }), { id });
      onRefresh();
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
  }, [slug, status, nameOf, settled, onRefresh, setParams, t]);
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
