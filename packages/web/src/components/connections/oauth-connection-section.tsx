import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Spinner } from "@rome-os/ui/spinner";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/rome-confirm-dialog";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { ConnectionSlotCard, SlotCeremonyFrame } from "@/components/connection-slot-card";
import { SetupRenderer } from "@/components/setup/setup-renderer";
import { useSetup } from "@/components/setup/use-setup";
import { warnIfAccessKept } from "@/components/connections/access-kept-warning";
import {
  INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS,
  revokeConnectionGrant,
} from "@/lib/connections-api";
import { isElectronShell } from "@/lib/electron-shell";
import {
  connectionIdentitySubtitle,
  type ConnectionCard,
  type ConnectionSlot,
} from "@/lib/connection-cards";

/**
 * Hand the guardian to the broker, or to GitHub's page that installs Rome's
 * GitHub App.
 *
 * In the desktop shell that has to be the SYSTEM browser. The Electron window
 * is a fresh session with no keychain and no platform authenticator, so an
 * account whose second factor is a passkey or Touch ID cannot finish signing in
 * inside the app at all. `window.open` reaches the shell's
 * `setWindowOpenHandler`, which forwards the URL to the system browser and
 * denies the Electron window — no preload bridge needed.
 *
 * Everywhere else this stays a same-window navigation: a browser dashboard has
 * the user's own session and extensions already, and a new tab would be a
 * gratuitous change to a flow that works.
 */
function openAuthorizeUrl(url: string): void {
  if (isElectronShell()) {
    window.open(url);
    return;
  }
  window.location.assign(url);
}

/**
 * OAuth (Rome Cloud-brokered) connection slot as a full slot card — the
 * self-composing pattern (see `discord-connect-card.tsx`). Serves
 * github/google/slack.
 *
 * Connect/reconnect run through the generic setup (#1611): the
 * setup's first state is `awaiting-redirect`, so clicking Connect hands the
 * guardian off to the broker; the return leg (handled by the OAuth callback
 * page) resumes the setup, which redeems and grants. There is NO bespoke
 * per-provider fetch logic here — the card renders from generic setup states and
 * an availability hint carried on the connection payload.
 *
 * - Unconnected → the frame's `+` bullets + privacy note, and a Connect
 *   button that starts the setup (→ redirect to the broker). While a
 *   returned setup finishes redeeming, the standard renderer narrates it.
 * - Unavailable → a disabled Connect button for unconnected slots. Connected
 *   slots keep the account summary and Disconnect, with the reason below.
 * - Connected → the account identity in the card header (avatar when present)
 *   with optional account detail, Disconnect + Reconnect.
 * - Degraded → an "Access expired" notice below the summary, with Reconnect
 *   beside Disconnect when a new setup can start.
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
  const [disconnecting, setDisconnecting] = useState(false);
  const { confirm, dialog } = useConfirm();

  const label = card.label;
  const shopifyInstallUrl = card.service === "shopify" ? (card.connect?.url ?? null) : null;
  // Rome's GitHub App reaches only the repositories it is installed on, which
  // the guardian picks on GitHub. The page opens where the broker does, and
  // GitHub's Setup URL brings the browser back here through Rome Cloud.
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
  const githubAppInstallLink = (variant: "default" | "outline", size?: "sm") =>
    githubAppInstallUrl ? (
      <Button variant={variant} size={size} onClick={() => openAuthorizeUrl(githubAppInstallUrl)}>
        {t("connections.oauth.githubApp.install")}
      </Button>
    ) : null;

  // A connect of Rome's GitHub App that reaches no installation goes straight
  // on to GitHub's install page, so connecting and picking repositories is one
  // trip. In a browser the OAuth callback does that before this card shows. In
  // the desktop shell the callback runs in the system browser, which has no
  // dashboard session to count with, so this card does it once the setup it
  // watches finishes. "Just connected" lasts until the installations are
  // known, so a later change never sends the guardian away, and no longer than
  // the dashboard's quick reads of an unknown count: a late answer must not
  // pull the guardian off a page they are by then using.
  const [justConnected, setJustConnected] = useState(false);
  useEffect(() => {
    if (!justConnected) return;
    const expire = setTimeout(() => setJustConnected(false), INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS);
    return () => clearTimeout(expire);
  }, [justConnected]);
  useEffect(() => {
    if (!justConnected || slot.state !== "working" || installations === null) return;
    setJustConnected(false);
    if (installations === 0 && githubAppInstallUrl) openAuthorizeUrl(githubAppInstallUrl);
  }, [justConnected, slot.state, installations, githubAppInstallUrl]);

  // The setup addresses the connection by id, or by the bare service name when
  // the guardian has never connected (the terminal grant mints the row).
  const setup = useSetup({
    idOrKind: slot.connectionId ?? card.service,
    grant: slot.grant ?? "",
    activeCid: slot.activeSetupCid,
    onDone: () => {
      if (isElectronShell()) setJustConnected(true);
      void onRefresh();
    },
  });

  // Only auto-forward a redirect the guardian just initiated THIS session (the
  // click set `initiated`). A passive reattach to a parked `awaiting-redirect`
  // setup — the guardian abandoned the broker and navigated back — must NOT
  // bounce them out again; it renders a manual resume/cancel affordance instead,
  // so they can escape the flow.
  const initiatedRef = useRef(false);
  function beginConnect(force = false) {
    initiatedRef.current = true;
    setup.start(force);
  }

  // A setup that asks something before the hand-off (Shopify's store) parks at
  // `awaiting-input`, which clears the initiation intent. Submitting the form is
  // the guardian continuing the same connect, so re-arm it: the redirect that
  // follows opens on its own.
  function submitSetup(answers: Record<string, string>) {
    initiatedRef.current = true;
    return setup.submit(answers);
  }

  const redirectUrl = setup.state?.status === "awaiting-redirect" ? setup.state.url : null;
  useEffect(() => {
    if (redirectUrl && initiatedRef.current) {
      initiatedRef.current = false;
      openAuthorizeUrl(redirectUrl);
    }
  }, [redirectUrl]);

  // Clear the initiation intent whenever a start settles anywhere that ISN'T the
  // broker hand-off (an error, or any non-redirect state), so a stale ref can't
  // let a LATER passive reattach auto-forward — keeping the guard robust against
  // future state-machine changes.
  useEffect(() => {
    if (setup.error || (setup.state && setup.state.status !== "awaiting-redirect")) {
      initiatedRef.current = false;
    }
  }, [setup.error, setup.state]);

  async function handleDisconnect() {
    if (!slot.connectionId || !slot.grant) return;
    setDisconnecting(true);
    const result = await revokeConnectionGrant(slot.connectionId, slot.grant);
    if (!result.ok) {
      onFlash(result.error || t("channels.disconnectFailedFallback"));
    } else {
      // Drop any stale terminal setup state so the unconnected card offers a
      // fresh Connect instead of the previous "done"/"cancelled" view.
      setup.reset();
      onRefresh();
      warnIfAccessKept(result);
    }
    setDisconnecting(false);
  }

  // Shown wherever a setup is parked at `awaiting-redirect` — the unconnected
  // card AND the connected one, because Reconnect parks there too and the
  // desktop shell no longer navigates the window away.
  const pendingRedirectControls = redirectUrl ? (
    <div className="space-y-2">
      <p className="text-ui text-muted-foreground">
        {t("connections.oauth.resumePending", { label })}
      </p>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => openAuthorizeUrl(redirectUrl)}>
          {t("common.connect")}
        </Button>
        <Button variant="ghost" size="sm" disabled={setup.busy} onClick={setup.cancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  ) : null;

  const unavailableReason =
    card.connect && !card.connect.available
      ? (card.connect.unavailableReason ?? t("connections.oauth.unavailable"))
      : null;
  if (slot.state === null && unavailableReason !== null) {
    return (
      <ConnectionSlotCard
        service={card.service}
        slot={slot}
        state="unconnected"
        role={role}
        icon={<ConnectionBrandBadge connection={card.service} />}
      >
        <div>
          <Button variant="outline" disabled title={unavailableReason}>
            {t("common.connect")}
          </Button>
          <p className="mt-2 text-ui text-muted-foreground">{unavailableReason}</p>
        </div>
      </ConnectionSlotCard>
    );
  }

  if (slot.state === null) {
    return (
      <ConnectionSlotCard
        service={card.service}
        slot={slot}
        state="unconnected"
        role={role}
        icon={<ConnectionBrandBadge connection={card.service} />}
      >
        {redirectUrl ? (
          // A setup parked at the broker hand-off. In a browser a
          // freshly-initiated redirect has already navigated away, so reaching
          // here is a passive reattach; in the desktop shell the hand-off went
          // to the system browser and this window stays put, so this is also
          // what the guardian looks at while they finish over there. Either way
          // the affordance is the same: reopen, or cancel and escape the flow.
          pendingRedirectControls
        ) : setup.state && setup.state.status !== "cancelled" ? (
          <SlotCeremonyFrame>
            <SetupRenderer
              state={setup.state}
              busy={setup.busy}
              error={setup.error}
              onSubmit={submitSetup}
              onCancel={setup.cancel}
              onRetry={() => beginConnect(true)}
              labels={{ continue: t("common.connect") }}
            />
          </SlotCeremonyFrame>
        ) : shopifyInstallUrl ? (
          <div>
            {setup.error && <p className="mb-2 text-ui text-destructive-fg">{setup.error}</p>}
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <a href={shopifyInstallUrl} target="_blank" rel="noopener noreferrer">
                  {t("connections.oauth.shopify.connect")}
                </a>
              </Button>
              <Button variant="ghost" disabled={setup.busy} onClick={() => beginConnect()}>
                {t("connections.oauth.shopify.ownApp")}
              </Button>
            </div>
            <p className="mt-2 text-ui text-muted-foreground">
              {t("connections.oauth.shopify.installNote")}
            </p>
          </div>
        ) : (
          <div>
            {setup.error && <p className="mb-2 text-ui text-destructive-fg">{setup.error}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={setup.busy}
                aria-label={setup.busy ? t("common.connecting") : undefined}
                onClick={() => beginConnect()}
              >
                {setup.busy && <Spinner data-icon="inline-start" label={t("common.connecting")} />}
                {t("common.connect")}
              </Button>
            </div>
          </div>
        )}
      </ConnectionSlotCard>
    );
  }

  // Connected (working or broken): the account identity is the card
  // title. The handle/email becomes the subtitle when it adds information
  // beyond the title.
  const expired = slot.status?.state === "broken";
  const accountLine = slot.identity ?? label;

  const disconnectAction = (
    <Button
      variant="destructive"
      size="sm"
      disabled={disconnecting}
      aria-label={disconnecting ? t("common.disconnecting") : undefined}
      onClick={() =>
        confirm(
          {
            title: t("channels.disconnectConfirmTitle", { name: accountLine }),
            // A mailbox's collected mail is deleted with the connection, and
            // connecting again does not bring it back.
            description:
              card.service === "google" || card.service === "microsoft"
                ? t("channels.disconnectConfirmBodyMail")
                : t("channels.disconnectConfirmBodyAccess"),
            confirmLabel: t("common.disconnect"),
          },
          () => void handleDisconnect(),
        )
      }
    >
      {disconnecting && (
        <Spinner data-icon="inline-start" size="sm" label={t("common.disconnecting")} />
      )}
      {t("common.disconnect")}
    </Button>
  );

  const connectedSubtitle = connectionIdentitySubtitle(slot.display, accountLine);

  const inputState = setup.state?.status === "awaiting-input" ? setup.state : null;
  const canStartReconnect = unavailableReason === null && !inputState && !pendingRedirectControls;
  const reconnectAction = shopifyInstallUrl ? (
    <Button asChild variant={expired ? "default" : "outline"} size="sm">
      <a href={shopifyInstallUrl} target="_blank" rel="noopener noreferrer">
        {t("connections.oauth.reconnect")}
      </a>
    </Button>
  ) : (
    <Button
      variant={expired ? "default" : "outline"}
      size="sm"
      disabled={setup.busy}
      aria-label={setup.busy ? t("connections.oauth.reconnecting") : undefined}
      onClick={() => beginConnect(true)}
    >
      {setup.busy && (
        <Spinner data-icon="inline-start" size="sm" label={t("connections.oauth.reconnecting")} />
      )}
      {t("connections.oauth.reconnect")}
    </Button>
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
        canStartReconnect ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {reconnectAction}
            {disconnectAction}
          </div>
        ) : (
          disconnectAction
        )
      }
    >
      {dialog}
      {expired && unavailableReason === null && (
        <p className="text-ui text-warning-fg">{t("connections.oauth.accessExpired")}</p>
      )}
      {unavailableReason !== null ? (
        <p className="text-ui text-muted-foreground">{unavailableReason}</p>
      ) : inputState ? (
        // A reconnect whose setup asks something before the hand-off (Shopify
        // asks which store) renders that form here, as the unconnected card does.
        <SlotCeremonyFrame>
          <SetupRenderer
            state={inputState}
            busy={setup.busy}
            error={setup.error}
            onSubmit={submitSetup}
            onCancel={setup.cancel}
            onRetry={() => beginConnect(true)}
            labels={{ continue: t("connections.oauth.reconnect") }}
          />
        </SlotCeremonyFrame>
      ) : pendingRedirectControls ? (
        <SlotCeremonyFrame>{pendingRedirectControls}</SlotCeremonyFrame>
      ) : shopifyInstallUrl ? (
        <div className="space-y-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={setup.busy}
            onClick={() => beginConnect(true)}
          >
            {t("connections.oauth.shopify.ownApp")}
          </Button>
          <p className="text-ui text-muted-foreground">
            {t("connections.oauth.shopify.installNote")}
          </p>
        </div>
      ) : awaitingApproval.length > 0 || noRepositories || githubAppInstallUrl ? (
        <div className="space-y-2">
          {awaitingApproval.map((account) => (
            <div key={account.login} className="space-y-2">
              <p className="text-ui text-warning-fg">
                {t(
                  account.organization
                    ? "connections.oauth.githubApp.newPermissions.organization"
                    : "connections.oauth.githubApp.newPermissions.personal",
                  { login: account.login },
                )}
              </p>
              <Button size="sm" onClick={() => openAuthorizeUrl(account.settingsUrl)}>
                {t("connections.oauth.githubApp.newPermissions.review")}
              </Button>
            </div>
          ))}
          {noRepositories && (
            <p className="text-ui text-warning-fg">
              {t("connections.oauth.githubApp.noRepositories")}
            </p>
          )}
          {githubAppInstallLink(noRepositories ? "default" : "outline", "sm")}
        </div>
      ) : null}
    </ConnectionSlotCard>
  );
}
