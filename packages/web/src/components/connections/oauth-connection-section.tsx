import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionSlotCard } from "@/components/connection-slot-card";
import {
  AccountActions,
  disconnectCost,
  useDisconnect,
} from "@/components/connections/account-actions";
import { TileConnect } from "@/components/connections/tile-connect";
import { INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS } from "@/lib/connections-api";
import { isElectronShell } from "@/lib/electron-shell";
import { openPlatformPage } from "@/lib/external-page";
import {
  connectionIdentitySubtitle,
  type ConnectionCard,
  type ConnectionSlot,
} from "@/lib/connection-cards";

/**
 * OAuth (Rome Cloud-brokered) connection slot as a full slot card. Serves
 * github/google/slack/shopify.
 *
 * Connect and Reconnect run through `TileConnect`, as every other entry point
 * does: the broker's sign-in page opens in a new tab (the system browser from
 * the Mac app), a form asked before it (Shopify's store) opens the dialog, and
 * a setup still running from before shows again in place of the button.
 *
 * - Unconnected → the frame's `+` bullets + privacy note, and Connect.
 * - Unavailable → a disabled Connect button for unconnected slots. Connected
 *   slots keep the account summary and Disconnect, with the reason below.
 * - Connected → the account identity in the card header (avatar when present)
 *   with optional account detail, Disconnect + Reconnect.
 * - Degraded → an "Access expired" notice below the summary, and Reconnect as
 *   the main action.
 *
 * Shopify's connect hint is Shopify's install link, so its Connect and Reconnect
 * open that link in a new tab instead of starting the setup. Shopify asks which
 * store there, and the connection lands through Rome Cloud while this card
 * refetches. The setup, which asks for the store, runs only for a guardian's own
 * Shopify app.
 */
export function OAuthConnectionSection({
  card,
  slot,
  role,
  onRefresh,
  onFlash,
}: {
  card: ConnectionCard;
  slot: ConnectionSlot;
  role: "primary" | "secondary";
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");

  const label = card.label;
  const shopifyInstallUrl = card.service === "shopify" ? (card.connect?.url ?? null) : null;
  // Rome's GitHub App reaches only the repositories it is installed on, which
  // the guardian picks on GitHub.
  const githubAppInstallUrl = card.install?.url ?? null;
  const installations = card.install?.installations ?? null;
  const noRepositories = installations === 0;
  // Installations that have not approved permissions the app asks for since:
  // an owner of the account approves them on the installation's GitHub page.
  const awaitingApproval = (card.install?.accounts ?? []).flatMap((account) =>
    account.newPermissions?.length && account.settingsUrl
      ? [{ ...account, settingsUrl: account.settingsUrl }]
      : [],
  );
  const githubPage = (url: string, words: string, variant: "default" | "outline") => (
    // A long installation name wraps rather than overflow a narrow pane.
    <Button
      asChild
      variant={variant}
      size="sm"
      className="h-auto min-h-[var(--control-h-sm)] max-w-full whitespace-normal wrap-anywhere py-1"
    >
      <a href={url} target="_blank" rel="noreferrer">
        {words}
      </a>
    </Button>
  );

  // A connect of Rome's GitHub App that reaches no installation goes straight
  // on to GitHub's install page, so connecting and picking repositories is one
  // trip. In a browser the OAuth callback tab does that. In the desktop shell
  // the callback runs in the system browser, which has no dashboard session to
  // count with, so this card does it once the setup it watches finishes. "Just
  // connected" lasts until the installations are known, so a later change
  // never sends the guardian away, and no longer than the dashboard's quick
  // reads of an unknown count: a late answer must not pull the guardian off a
  // page they are by then using.
  const [justConnected, setJustConnected] = useState(false);
  // The list can show the new account before the setup's last poll, which
  // swaps Connect for the connected card, so the card notices the change too.
  // Only a connect this card started or showed counts, not one from another
  // browser that a refresh happens to bring.
  const unconnected = useRef(slot.state === null);
  const watched = useRef(false);
  if (slot.activeSetupCid) watched.current = true;
  useEffect(() => {
    if (unconnected.current && watched.current && slot.state === "working" && isElectronShell()) {
      setJustConnected(true);
    }
    unconnected.current = slot.state === null;
    watched.current = false;
  }, [slot.state]);
  useEffect(() => {
    if (!justConnected) return;
    const expire = setTimeout(() => setJustConnected(false), INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS);
    return () => clearTimeout(expire);
  }, [justConnected]);
  useEffect(() => {
    if (!justConnected || slot.state !== "working" || installations === null) return;
    setJustConnected(false);
    if (installations === 0 && githubAppInstallUrl) openPlatformPage(githubAppInstallUrl);
  }, [justConnected, slot.state, installations, githubAppInstallUrl]);

  const { disconnect, disconnecting } = useDisconnect({
    connectionId: slot.connectionId,
    name: slot.identity ?? card.label,
    onDisconnected: onRefresh,
    onFailed: onFlash,
  });

  // The setup addresses the connection by id, or by the bare service name when
  // the guardian has never connected (the terminal grant mints the row).
  const start = `/api/connections/${encodeURIComponent(slot.connectionId ?? card.service)}/grants/${encodeURIComponent(slot.grant ?? "")}/setup`;
  const connect = ({
    again,
    prominent,
    words,
  }: {
    again: boolean;
    prominent: boolean;
    words?: string;
  }) => (
    <span className="contents" onClickCapture={() => (watched.current = true)}>
      <TileConnect
        service={card.service}
        name={label}
        start={start}
        again={again}
        label={words}
        prominent={prominent}
        onConnected={() => {
          if (isElectronShell()) setJustConnected(true);
          onRefresh();
        }}
        onRefresh={onRefresh}
        onFlash={onFlash}
        // A sign-in found running that connects goes on as a click's would.
        onConnectedElsewhere={() => {
          if (isElectronShell()) setJustConnected(true);
          onRefresh();
        }}
        // A sign-in running from before a reload is this card's to watch too,
        // until it ends other than connected.
        onRunning={(running) => {
          watched.current = running;
        }}
      />
    </span>
  );
  const ownShopifyApp = (again: boolean) => (
    <div className="space-y-2">
      {connect({ again, prominent: false, words: t("connections.oauth.shopify.ownApp") })}
      <p className="text-ui text-muted-foreground">{t("connections.oauth.shopify.installNote")}</p>
    </div>
  );

  const unavailableReason =
    card.connect && !card.connect.available
      ? (card.connect.unavailableReason ?? t("connections.oauth.unavailable"))
      : null;

  if (slot.state === null) {
    return (
      <ConnectionSlotCard
        service={card.service}
        slot={slot}
        state="unconnected"
        role={role}
        icon={<ConnectionBrandBadge connection={card.service} />}
      >
        {unavailableReason !== null ? (
          <div>
            <Button variant="outline" disabled title={unavailableReason}>
              {t("common.connect")}
            </Button>
            <p className="mt-2 text-ui text-muted-foreground">{unavailableReason}</p>
          </div>
        ) : shopifyInstallUrl ? (
          <div className="space-y-2">
            <Button asChild>
              <a href={shopifyInstallUrl} target="_blank" rel="noopener noreferrer">
                {t("connections.oauth.shopify.connect")}
              </a>
            </Button>
            {ownShopifyApp(false)}
          </div>
        ) : (
          connect({ again: false, prominent: true })
        )}
      </ConnectionSlotCard>
    );
  }

  // Connected (working or broken): the account identity is the card
  // title. The handle/email becomes the subtitle when it adds information
  // beyond the title.
  const expired = slot.status?.state === "broken";
  const accountLine = slot.identity ?? label;
  const connectedSubtitle = connectionIdentitySubtitle(slot.display, accountLine);

  const reconnectAction =
    unavailableReason !== null ? undefined : shopifyInstallUrl ? (
      <Button asChild variant={expired ? "default" : "outline"} size="sm">
        <a href={shopifyInstallUrl} target="_blank" rel="noopener noreferrer">
          {t("connections.oauth.reconnect")}
        </a>
      </Button>
    ) : (
      connect({ again: true, prominent: false })
    );

  return (
    <ConnectionSlotCard
      service={card.service}
      slot={slot}
      state="connected"
      role={role}
      identityTitle={accountLine}
      connectedSubtitle={connectedSubtitle}
      action={
        <AccountActions
          name={accountLine}
          disconnect={disconnect}
          disconnecting={disconnecting}
          cost={disconnectCost(card.service, slot.link)}
          reconnect={reconnectAction}
        />
      }
    >
      {expired && unavailableReason === null && (
        <p className="text-ui text-warning-fg">{t("connections.oauth.accessExpired")}</p>
      )}
      {unavailableReason !== null ? (
        <p className="text-ui text-muted-foreground">{unavailableReason}</p>
      ) : shopifyInstallUrl ? (
        ownShopifyApp(true)
      ) : awaitingApproval.length > 0 || githubAppInstallUrl ? (
        // The header says what GitHub still needs; here are only the pages
        // where it is done.
        <div className="flex flex-wrap gap-2">
          {awaitingApproval.map((account) => (
            <span key={account.login} className="min-w-0 max-w-full">
              {githubPage(
                account.settingsUrl,
                t("connections.oauth.githubApp.newPermissions.review", { login: account.login }),
                "default",
              )}
            </span>
          ))}
          {githubAppInstallUrl &&
            githubPage(
              githubAppInstallUrl,
              t("connections.oauth.githubApp.install"),
              noRepositories ? "default" : "outline",
            )}
        </div>
      ) : null}
    </ConnectionSlotCard>
  );
}
