import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { ComposioProjectRow, ComposioWebhookRow } from "@/components/connections/composio-services";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionSlotCard } from "@/components/connection-slot-card";
import { runComposioLogin, runComposioLogout } from "@/lib/connection-connect";
import { openPlatformPage } from "@/lib/external-page";
import type { ConnectionCard, ConnectionSlot } from "@/lib/connection-cards";
import type { ComposioCliStatus } from "@/lib/provider-types";

/**
 * Composio ACCOUNT broker slot as a full slot card — the self-composing pattern.
 * The account login is a browser-leg flow: `runComposioLogin` opens the Composio
 * login URL and polls until signed in, then refreshes the integrations feed.
 * Connected → the frame's `✓` bullets + a Disconnect action in the header. The
 * install gate lives upstream (the Connections page offers this account only when
 * the CLI is installed), so here we only ever render connect/disconnect.
 *
 * This surface may be retired soon; the conversion is intentionally minimal —
 * behaviour is unchanged from the original inline section.
 */

export function ComposioConnectionSection({
  card,
  slot,
  role,
  composio,
  onRefresh,
  onFlash,
}: {
  card: ConnectionCard;
  slot: ConnectionSlot;
  role: "primary" | "secondary";
  composio: ComposioCliStatus | null;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const [pending, setPending] = useState<"connect" | "disconnect" | null>(null);
  // The sign-in tab opens only after the request returns, which a strict popup
  // blocker (iOS Safari) can refuse. Kept while the sign-in runs, so Open tab
  // can open it again from a click of its own.
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const { confirm, dialog } = useConfirm();

  const installed = Boolean(composio?.installed);
  const loggedIn = Boolean(composio?.loggedIn);

  async function connect() {
    setPending("connect");
    try {
      const result = await runComposioLogin({
        onLoginUrl: (url) => {
          setLoginUrl(url);
          openPlatformPage(url, { noReferrer: true });
        },
      });
      if (!result.ok) {
        onFlash(result.error);
        return;
      }
      onRefresh();
    } finally {
      setPending(null);
      setLoginUrl(null);
    }
  }

  async function disconnect() {
    setPending("disconnect");
    try {
      const result = await runComposioLogout();
      if (!result.ok) {
        onFlash(result.error);
        return;
      }
      onRefresh();
    } finally {
      setPending(null);
    }
  }

  if (!installed) {
    return (
      <ConnectionSlotCard
        service={card.service}
        slot={slot}
        state="unconnected"
        role={role}
        icon={<ConnectionBrandBadge connection={card.service} />}
      >
        <p className="text-ui text-muted-foreground">{t("connections.composio.unavailable")}</p>
      </ConnectionSlotCard>
    );
  }

  const disconnectAction = loggedIn ? (
    <Button
      variant="destructive"
      size="sm"
      disabled={pending !== null}
      aria-label={pending === "disconnect" ? t("common.disconnecting") : undefined}
      onClick={() =>
        confirm(
          {
            title: t("connections.composio.disconnectTitle"),
            description: t("connections.composio.disconnectBody"),
            confirmLabel: t("common.disconnect"),
          },
          () => void disconnect(),
        )
      }
    >
      {pending === "disconnect" && (
        <Spinner data-icon="inline-start" size="sm" label={t("common.disconnecting")} />
      )}
      {t("common.disconnect")}
    </Button>
  ) : undefined;

  return (
    <ConnectionSlotCard
      service={card.service}
      slot={slot}
      state={loggedIn ? "connected" : "unconnected"}
      role={role}
      icon={<ConnectionBrandBadge connection={card.service} />}
      action={disconnectAction}
    >
      {dialog}
      {loggedIn ? (
        <div className="flex flex-col gap-2">
          <ComposioProjectRow onFlash={onFlash} />
          <ComposioWebhookRow onFlash={onFlash} />
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={pending !== null || Boolean(composio?.loginPending)}
            aria-label={
              pending === "connect" || composio?.loginPending ? t("common.connecting") : undefined
            }
            onClick={() => void connect()}
          >
            {(pending === "connect" || composio?.loginPending) && (
              <Spinner data-icon="inline-start" label={t("common.connecting")} />
            )}
            {t("common.connect")}
          </Button>
          {loginUrl ? (
            <Button
              variant="outline"
              onClick={() => openPlatformPage(loginUrl, { noReferrer: true })}
            >
              {t("connections.composioServices.openTab")}
            </Button>
          ) : null}
        </div>
      )}
    </ConnectionSlotCard>
  );
}
