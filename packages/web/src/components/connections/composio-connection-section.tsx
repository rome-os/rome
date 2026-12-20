import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { ComposioProjectRow, ComposioWebhookRow } from "@/components/connections/composio-services";
import { Button } from "@/components/ui/button";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionSlotCard } from "@/components/connection-slot-card";
import { runComposioLogin } from "@/lib/connection-connect";
import { openPlatformPage } from "@/lib/external-page";
import type { ConnectionCard, ConnectionSlot } from "@/lib/connection-cards";
import type { ComposioCliStatus } from "@/lib/provider-types";

/**
 * Composio ACCOUNT broker slot as a full slot card — the self-composing pattern.
 * The account login is a browser-leg flow: `runComposioLogin` opens the Composio
 * login URL and polls until signed in, then refreshes the integrations feed.
 * Connected → the frame's `✓` bullets and the project and webhook rows. The
 * install gate lives upstream (the Connections page offers this account only when
 * the CLI is installed), so here we only ever render connect.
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
  const [pending, setPending] = useState(false);
  // The sign-in tab opens only after the request returns, which a strict popup
  // blocker (iOS Safari) can refuse. Kept while the sign-in runs, so Open tab
  // can open it again from a click of its own.
  const [loginUrl, setLoginUrl] = useState<string | null>(null);

  const installed = Boolean(composio?.installed);
  const loggedIn = Boolean(composio?.loggedIn);

  async function connect() {
    setPending(true);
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
      setPending(false);
      setLoginUrl(null);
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

  return (
    <ConnectionSlotCard
      service={card.service}
      slot={slot}
      state={loggedIn ? "connected" : "unconnected"}
      role={role}
      icon={<ConnectionBrandBadge connection={card.service} />}
    >
      {loggedIn ? (
        <div className="flex flex-col gap-2">
          <ComposioProjectRow onFlash={onFlash} />
          <ComposioWebhookRow onFlash={onFlash} />
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={pending || Boolean(composio?.loginPending)}
            aria-label={pending || composio?.loginPending ? t("common.connecting") : undefined}
            onClick={() => void connect()}
          >
            {(pending || composio?.loginPending) && (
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
