import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Spinner } from "@rome-os/ui/spinner";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { CHANNEL_CONFIGS } from "@/components/channels/channel-connect-card";
import { SetupRenderer } from "@/components/setup/setup-renderer";
import { useSetup } from "@/components/setup/use-setup";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { isElectronShell } from "@/lib/electron-shell";
import { cancelSetup, getSetupState, isTerminalSetup, type SetupState } from "@/lib/setup-api";

/**
 * Connect, from a tile in Settings › Connections.
 *
 * The tile starts the setup at `start`, where core says to connect a new
 * account or give a broken one access again. A setup that hands the guardian
 * to the platform (a sign-in page, Slack's approve screen) opens that page in
 * a new tab, and the tile shows a spinner and Cancel until the setup ends. A
 * setup that needs nothing from the guardian (email, agents) shows the same
 * spinner. A setup that asks the guardian something here, a form or a QR code,
 * opens a dialog. When the setup connects, a toast says so and the refreshed
 * list moves the tile to Connected.
 */
export function TileConnect({
  service,
  name,
  start,
  again = false,
  label,
  onConnected,
  cancelOnLeave = false,
  onRefresh,
  onFlash,
}: {
  /** The kind of connection: its brand, and its setup's presets. */
  service: string;
  /** The kind's name, as the toast and the dialog say it. */
  name: string;
  /** Where core says to start the setup. */
  start: string;
  /** Gives a connected account's access again: Reconnect, in place of
   *  Connect. */
  again?: boolean;
  /** The button's words, in place of Connect or Reconnect. */
  label?: string;
  /** Called with the account the setup connected, in place of refreshing. */
  onConnected?: (connectionId: string | null) => void;
  /** Cancel the setup when the tile goes away, so a new account cannot
   *  connect after the guardian left the pane that asked for it. */
  cancelOnLeave?: boolean;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const config = CHANNEL_CONFIGS[service];
  // A page to open once connecting is done (Discord's page that adds Rome's
  // bot to a server), reserved in the click so the browser allows it.
  const pageAfter = useRef<Window | null | undefined>(undefined);
  // The page the browser would not open by itself, offered as a link instead.
  const [blockedPage, setBlockedPage] = useState<string | null>(null);
  // Whether the guardian pressed Connect, so only their own setup opens pages
  // or the dialog.
  const [started, setStarted] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // Whether the guardian took the other way through the setup's first form.
  const [other, setOther] = useState(false);
  const presets = config?.presets;

  const setup = useSetup({
    idOrKind: service,
    grant: "",
    startAt: start,
    cancelOnLeave,
    onDone: (connectionId) => {
      setStarted(false);
      setDialog(false);
      setBlockedPage(null);
      announce();
      if (onConnected) onConnected(connectionId);
      else onRefresh();
    },
  });

  // Says the account connected, and opens the page that follows connecting.
  // Runs once the tile is gone too, so it reads nothing of the tile's state.
  const announce = () => {
    // One toast per service, though a re-attached tile and a follower both
    // hear the same setup finish.
    toast.success(t("connections.connectedTo", { name }), {
      id: `connected:${service}`,
    });
    const tab = pageAfter.current;
    pageAfter.current = undefined;
    if (tab !== undefined && config?.pageAfterConnect) {
      config.pageAfterConnect
        .open(tab)
        .catch((cause: unknown) =>
          onFlash(
            (cause instanceof Error && cause.message) || t(config.pageAfterConnect!.failedKey),
          ),
        );
    }
  };
  // A refresh can move the card to Connected before this tile hears its setup
  // finish, which unmounts the tile. Its setup is then followed to the end,
  // so the guardian still hears it connected.
  const follow = useRef<(() => void) | null>(null);
  follow.current =
    started && setup.cid && setup.state && !isTerminalSetup(setup.state)
      ? followToEnd.bind(null, setup.cid, announce, () => pageAfter.current?.close())
      : null;
  useEffect(() => () => follow.current?.(), []);

  const state = started ? setup.state : null;
  // The first form a tile answers by itself, unless the guardian chose the
  // other way.
  const presetForm =
    presets !== undefined && state?.status === "awaiting-input" && state.form.id === presets.form;
  const answered = useRef<string | null>(null);
  const { submit } = setup;
  useEffect(() => {
    if (!presetForm || other || setup.error || !setup.cid || answered.current === setup.cid) return;
    answered.current = setup.cid;
    submit(presets.answers);
  }, [presetForm, other, setup.error, setup.cid, presets, submit]);

  const platformPage = state ? pageOf(state) : null;
  const opened = useRef<string | null>(null);
  // A start with no setup behind it (a Composio sign-in, Shopify's install
  // page) has nothing to follow once its page opens.
  const [handedOff, setHandedOff] = useState(false);
  const followable = setup.cid !== null;
  useEffect(() => {
    if (!platformPage || opened.current === platformPage) return;
    opened.current = platformPage;
    if (!openPage(platformPage)) setBlockedPage(platformPage);
    else if (!followable) setHandedOff(true);
  }, [platformPage, followable]);

  const asks = state !== null && asksHere(state);
  useEffect(() => {
    if (asks) setDialog(true);
  }, [asks]);

  // A setup that failed or was cancelled puts the tile back to Connect.
  const ended = state?.status === "failed" || state?.status === "cancelled";
  const failure = state?.status === "failed" ? state.reason : null;
  const { reset } = setup;
  // Puts the tile back to Connect.
  const close = useCallback(() => {
    pageAfter.current?.close();
    pageAfter.current = undefined;
    opened.current = null;
    setStarted(false);
    setDialog(false);
    setOther(false);
    answered.current = null;
    setBlockedPage(null);
    reset();
  }, [reset]);
  useEffect(() => {
    if (!ended) return;
    if (failure) onFlash(failure);
    close();
  }, [ended, failure, onFlash, close]);
  // The tile goes back to Connect, and the list reads again when the guardian
  // returns from the page.
  useEffect(() => {
    if (!handedOff) return;
    setHandedOff(false);
    close();
  }, [handedOff, close]);
  // A setup the server lost (a restart, say) leaves the runner empty.
  const lost = started && !setup.busy && !setup.cid && !setup.state && !setup.error;
  useEffect(() => {
    if (lost) close();
  }, [lost, close]);
  // A start that failed says why. An error inside the dialog stays there,
  // next to the answer it refused.
  useEffect(() => {
    if (setup.error && started && !dialog) {
      onFlash(setup.error);
      close();
    }
  }, [setup.error, started, dialog, onFlash, close]);

  const connect = () => {
    // The page after connecting is for a first connect only (Discord's add to
    // a server); Reconnect skips it, as the detail page does.
    if (config?.pageAfterConnect && !again) pageAfter.current = config.pageAfterConnect.reserve();
    opened.current = null;
    setOther(false);
    setBlockedPage(null);
    setStarted(true);
    setup.start(again);
  };
  // Closes the tile at once, even when the setup is already gone. The cancel
  // goes around the runner, so its late answer cannot land on a next Connect.
  // Connect waits for it: a start that reached the server first would rejoin
  // the setup being cancelled, and the cancel would then end it.
  const cancel = () => {
    if (setup.cid) {
      setCancelling(true);
      void cancelSetup(setup.cid)
        .catch(() => null)
        .finally(() => setCancelling(false));
    }
    close();
  };

  const waiting = started && !dialog && (setup.busy || (state !== null && !asks));
  return (
    <>
      {waiting ? (
        <span className="flex shrink-0 items-center gap-2">
          {blockedPage ? (
            <Button asChild size="sm" variant="outline">
              <a href={blockedPage} target="_blank" rel="noreferrer">
                {t("connections.openPlatform", { name })}
              </a>
            </Button>
          ) : (
            <Spinner size="sm" label={t("common.connecting")} />
          )}
          {setup.cid || blockedPage ? (
            <Button type="button" size="sm" variant="outline" onClick={cancel}>
              {t("common.cancel")}
            </Button>
          ) : null}
        </span>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={connect}
          disabled={cancelling}
          aria-label={
            label ??
            (again
              ? t("connections.reconnectService", { name })
              : t("connections.connectService", { name }))
          }
        >
          {label ?? (again ? t("channels.reconnect") : t("common.connect"))}
        </Button>
      )}
      <Dialog open={dialog} onClose={cancel} size="sm">
        <DialogHeader onClose={cancel} closeLabel={t("common.close")}>
          <div className="flex items-center gap-3">
            <ConnectionBrandBadge connection={service} />
            <DialogTitle>
              {again
                ? t("connections.reconnectService", { name })
                : t("connections.connectService", { name })}
            </DialogTitle>
          </div>
        </DialogHeader>
        <DialogBody>
          {presetForm && !other && !setup.error ? (
            <div className="flex justify-center py-6">
              <Spinner label={t("common.connecting")} />
            </div>
          ) : setup.state && setup.state.status !== "done" ? (
            <SetupRenderer
              state={setup.state}
              busy={setup.busy}
              error={setup.error}
              onSubmit={setup.submit}
              onCancel={cancel}
              onRetry={() => setup.start(true)}
              renderPresenting={config?.renderPresenting}
              labels={{ submit: t("common.connect") }}
              plain
              preset={presetForm && other ? presets.other.answers : undefined}
              aside={
                presets && !other && asks ? (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    onClick={() => {
                      setOther(true);
                      setup.start(true);
                    }}
                  >
                    {t(presets.other.labelKey)}
                  </Button>
                ) : undefined
              }
            />
          ) : null}
        </DialogBody>
      </Dialog>
    </>
  );
}

/** The platform page a setup sends the guardian to: a sign-in page, or the
 *  one link of a page that waits on the platform (Slack's approve screen).
 *  Never true together with `asksHere`. */
function pageOf(state: SetupState): string | null {
  if (state.status === "awaiting-redirect") return state.url;
  // A view that asks here (a QR code beside a link) opens only the dialog.
  if (asksHere(state)) return null;
  if (state.status !== "presenting" || !state.view.progress || state.view.qr) return null;
  const link = state.view.links?.find((each) => /^https?:\/\//.test(each.url));
  return link?.url ?? null;
}

/** Whether a setup waits on the guardian here: a form, a QR code, or a view
 *  that is not just a wait on the platform. */
function asksHere(state: SetupState): boolean {
  if (state.status === "awaiting-input") return true;
  if (state.status !== "presenting") return false;
  const { view } = state;
  if (view.qr || view.links?.some((link) => link.url.startsWith("data:image/"))) return true;
  if (!view.progress) return true;
  return (view.links ?? []).some((link) => !/^https?:\/\//.test(link.url));
}

/** Opens a platform page in a new tab, or in the system browser from the Mac
 *  app, whose window has no passkeys. False when the browser blocked it. */
function openPage(url: string): boolean {
  if (isElectronShell()) {
    window.open(url);
    return true;
  }
  const tab = window.open(url, "_blank");
  if (!tab) return false;
  tab.opener = null;
  return true;
}

const FOLLOW_POLL_MS = 1000;
const FOLLOW_LIMIT = 300;

/** Polls a setup no tile shows until it ends, then runs `done` if it
 *  connected, or `ended` otherwise. */
async function followToEnd(cid: string, done: () => void, ended: () => void): Promise<void> {
  for (let i = 0; i < FOLLOW_LIMIT; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS));
    const state = await getSetupState(cid).catch(() => null);
    if (state && !isTerminalSetup(state)) continue;
    if (state?.status === "done") done();
    else ended();
    return;
  }
  ended();
}
