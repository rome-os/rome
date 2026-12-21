import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight } from "lucide-react";
import { toast } from "sonner";
import { Spinner } from "@rome-os/ui/spinner";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { SetupRenderer } from "@/components/setup/setup-renderer";
import { useSetup } from "@/components/setup/use-setup";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PAGE_AFTER_CONNECT } from "@/components/connections/page-after-connect";
import { openPlatformPage, type PlatformPage } from "@/lib/external-page";
import {
  cancelSetup,
  getSetupState,
  isTerminalSetup,
  readRunningSetup,
  readSetupState,
  type SetupState,
} from "@/lib/setup-api";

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
 *
 * On mount the tile asks the server whether the guardian has a setup running
 * at `start` (one started before a reload, or in another tab). If so it reads
 * that setup until it ends, offering Continue and Cancel. Continue shows the
 * setup as the server has it now; a setup that ended meanwhile is never
 * started again by it. One that connects refreshes the page. The tile does
 * not cancel a setup it did not start when it goes away.
 */
export function TileConnect(props: Parameters<typeof TileConnectAt>[0]) {
  // A new start path is a new tile: nothing of the last one's setup carries.
  return <TileConnectAt key={props.start} {...props} />;
}

function TileConnectAt({
  service,
  name,
  start,
  again = false,
  label,
  prominent = false,
  onConnected,
  cancelOnLeave = false,
  chatId,
  onRefresh,
  onFlash,
  onRunning,
  onConnectedElsewhere,
}: {
  /** The kind of connection: its brand, and how its dialog draws a setup. */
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
  /** Draws Connect as the page's main action. */
  prominent?: boolean;
  /** Called with the account the setup connected, in place of refreshing. */
  onConnected?: (connectionId: string | null) => void;
  /** Cancel the setup when the tile goes away, so a new account cannot
   *  connect after the guardian left the pane that asked for it. */
  cancelOnLeave?: boolean;
  /** The chat that asked for the account, which Rome tells once it connects. */
  chatId?: string;
  onRefresh: () => void;
  onFlash: (message: string) => void;
  /** Called when a setup the tile found running, and was not clicked,
   *  connects: the page shows it connected and goes nowhere. Defaults to
   *  `onRefresh`. */
  onConnectedElsewhere?: () => void;
  /** Told when the tile finds a setup running that it did not start, and
   *  when that setup ends other than connected. */
  onRunning?: (running: boolean) => void;
}) {
  const { t } = useTranslation("settings");
  const after = PAGE_AFTER_CONNECT[service];
  // A page to open once connecting is done (Discord's page that adds Rome's
  // bot to a server), reserved in the click so the browser allows it.
  const pageAfter = useRef<PlatformPage | null | undefined>(undefined);
  // The page the browser would not open by itself, offered as a link instead.
  const [blockedPage, setBlockedPage] = useState<string | null>(null);
  // Whether the guardian pressed Connect, so only their own setup opens pages
  // or the dialog.
  const [started, setStarted] = useState(false);
  // Whether this setup began with the guardian's own click on Connect.
  const clicked = useRef(false);
  // The setup the guardian has running here that this tile did not start,
  // found on mount and read until it ends. A click on the tile makes a late
  // answer stale.
  const [running, setRunning] = useState<string | null>(null);
  // That read, which a Reconnect clicked before it answers waits for: it starts
  // over, and must not replace a setup the guardian could continue.
  const lookup = useRef<Promise<string | null>>(Promise.resolve(null));
  const [deciding, setDeciding] = useState(false);
  // Bumped by each click and by closing, so a wait on the read that a later
  // one overtook starts nothing.
  const clicks = useRef(0);
  const acted = useRef(false);
  const [dialog, setDialog] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const setup = useSetup({
    startAt: start,
    cancelOnLeave,
    chatId,
    onDone: (connectionId) => finished(connectionId),
  });

  // The setup connected: tell the guardian and the page.
  const finished = (connectionId: string | null) => {
    // A setup found running later was not started by this click, and a next
    // Connect must not reach this one.
    clicked.current = false;
    setup.reset();
    setStarted(false);
    setDialog(false);
    setBlockedPage(null);
    announce();
    if (onConnected) onConnected(connectionId);
    else onRefresh();
  };

  const onRunningRef = useRef(onRunning);
  onRunningRef.current = onRunning;
  useEffect(() => {
    let current = true;
    lookup.current = readRunningSetup(start).then((found) =>
      found && !isTerminalSetup(found.state) ? found.cid : null,
    );
    void lookup.current.then((cid) => {
      // Read once: what it found is `running` from here on, and a later
      // Reconnect starts over once that has ended.
      lookup.current = Promise.resolve(null);
      if (!current || acted.current || !cid) return;
      setRunning(cid);
      onRunningRef.current?.(true);
    });
    return () => {
      current = false;
      // A Reconnect still waiting on this read is for a tile that is gone.
      clicks.current += 1;
    };
  }, [start]);
  // Another page's setup connected: the page reads its list again, and
  // goes nowhere the guardian did not click.
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onConnectedElsewhere ?? onRefresh;
  // Read it until it ends. It may have ended by the time Continue or Cancel
  // reaches the server, which answers by its id, so a stale read is harmless.
  useEffect(() => {
    if (!running) return;
    let current = true;
    const handle = setInterval(() => {
      void readSetupState(running).then((next) => {
        if (!current || next === undefined || (next && !isTerminalSetup(next))) return;
        setRunning(null);
        if (next?.status === "done") onRefreshRef.current();
        else onRunningRef.current?.(false);
      });
    }, RUNNING_POLL_MS);
    return () => {
      current = false;
      clearInterval(handle);
    };
  }, [running]);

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
    if (tab !== undefined && after) {
      after
        .open(tab)
        .catch((cause: unknown) =>
          onFlash((cause instanceof Error && cause.message) || t(after.failedKey)),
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

  const platformPage = state ? pageOf(state) : null;
  const opened = useRef<string | null>(null);
  // A start with no setup behind it (a Composio service's authorize page, Shopify's install
  // page) has nothing to follow once its page opens.
  const [handedOff, setHandedOff] = useState(false);
  const followable = setup.cid !== null;
  useEffect(() => {
    if (!platformPage || opened.current === platformPage) return;
    opened.current = platformPage;
    // A setup shown again without a click offers its page as a link: only a
    // click may open a page by itself.
    // The click opens one page: a setup that replaced this one meanwhile
    // (another tab's Reconnect) is offered as a link.
    const mine = clicked.current;
    clicked.current = false;
    if (!mine || !openPlatformPage(platformPage)) setBlockedPage(platformPage);
    else if (!followable) setHandedOff(true);
  }, [platformPage, followable]);

  const asks = state !== null && asksHere(state);
  // A form or QR code read from the server waits behind Continue: another card
  // or tab may show it already, and one dialog per setup is enough.
  // A form answered with a page to go to (Shopify's store, then its sign-in)
  // leaves the dialog for the wait beside the button, which offers the page
  // when the browser would not open it. The setup keeps running.
  useEffect(() => {
    if (asks) setDialog(true);
    else if (platformPage) setDialog(false);
  }, [asks, platformPage]);

  // A setup that failed or was cancelled puts the tile back to Connect.
  const ended = state?.status === "failed" || state?.status === "cancelled";
  const failure = state?.status === "failed" ? state.reason : null;
  const { reset, cid } = setup;
  // Puts the tile back to Connect.
  const close = useCallback(() => {
    pageAfter.current?.close();
    pageAfter.current = undefined;
    opened.current = null;
    clicked.current = false;
    clicks.current += 1;
    setDeciding(false);
    setStarted(false);
    setDialog(false);
    setBlockedPage(null);
    reset();
  }, [reset]);
  useEffect(() => {
    if (!ended) return;
    if (failure) onFlash(failure);
    close();
  }, [ended, failure, onFlash, close]);
  // The tile goes back to Connect, and the page reads its list again, as it
  // learns of the connection only from there.
  useEffect(() => {
    if (!handedOff) return;
    setHandedOff(false);
    close();
    onRefresh();
  }, [handedOff, close, onRefresh]);
  // A setup the server lost (a restart, say) leaves the runner empty.
  const lost = started && !deciding && !setup.busy && !setup.cid && !setup.state && !setup.error;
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
    if (after && !again) pageAfter.current = after.reserve();
    opened.current = null;
    clicked.current = true;
    acted.current = true;
    setBlockedPage(null);
    setStarted(true);
    setRunning(null);
    clicks.current += 1;
    if (running) setup.join(running);
    else if (!again) setup.start(false);
    else {
      const click = clicks.current;
      setDeciding(true);
      void lookup.current.then((found) => {
        if (click !== clicks.current) return;
        setDeciding(false);
        if (found) setup.join(found);
        else setup.start(true);
      });
    }
  };
  // Closes the tile at once, even when the setup is already gone. The cancel
  // goes around the runner, so its late answer cannot land on a next Connect.
  // Connect waits for it: a start that reached the server first would rejoin
  // the setup being cancelled, and the cancel would then end it.
  const cancel = async () => {
    acted.current = true;
    const target = cid ?? running;
    if (running) onRunningRef.current?.(false);
    setRunning(null);
    close();
    if (!target) return;
    setCancelling(true);
    // A failed cancel is read back: the setup may be gone, over, or still live.
    const ended =
      (await cancelSetup(target).catch(() => null)) ??
      (await readSetupState(target).catch(() => undefined));
    setCancelling(false);
    if (ended === undefined || (ended !== null && !isTerminalSetup(ended))) {
      // Not cancelled: it may still connect, which the list shows once it
      // does. Following it here would race a next Connect that rejoins it.
      onFlash(t("connections.cancelFailed"));
      return;
    }
    // The setup can connect before the cancel reaches it, as when a QR was
    // scanned since the last poll. The runner was reset, so this hears it.
    if (ended?.status !== "done") return;
    finished(ended.grant?.connectionId ?? null);
  };
  const stop = () => void cancel();

  // A setup joined by Continue waits here until its first read lands.
  const waiting =
    started &&
    !dialog &&
    (deciding || setup.busy || (setup.cid !== null && state === null) || (state !== null && !asks));
  const button = (
    <Button
      type="button"
      size={prominent ? "md" : "sm"}
      variant={prominent ? "default" : "outline"}
      className="shrink-0"
      onClick={connect}
      disabled={cancelling}
      aria-label={
        running
          ? t("connections.openPlatform", { name })
          : (label ??
            (again
              ? t("connections.reconnectService", { name })
              : t("connections.connectService", { name })))
      }
    >
      {running
        ? t("connections.setup.actions.continue")
        : (label ?? (again ? t("channels.reconnect") : t("common.connect")))}
      {after && !again && <ArrowUpRight data-icon="inline-end" aria-hidden />}
    </Button>
  );
  return (
    <>
      {waiting ? (
        <span className="flex shrink-0 items-center gap-2">
          {blockedPage ? (
            <Button asChild size="sm" variant="outline">
              <a
                href={blockedPage}
                target="_blank"
                rel="noreferrer"
                // A page with no setup behind it is handed off once followed.
                onClick={() => {
                  if (!followable) setHandedOff(true);
                }}
              >
                {t("connections.openPlatform", { name })}
              </a>
            </Button>
          ) : (
            <Spinner size="sm" label={t("common.connecting")} />
          )}
          {setup.cid || blockedPage ? (
            <Button type="button" size="sm" variant="outline" onClick={stop}>
              {t("common.cancel")}
            </Button>
          ) : null}
        </span>
      ) : running ? (
        <span className="flex shrink-0 items-center gap-2">
          {button}
          <Button type="button" size="sm" variant="outline" onClick={stop}>
            {t("common.cancel")}
          </Button>
        </span>
      ) : (
        button
      )}
      <Dialog open={dialog} onClose={stop} size="sm">
        <DialogHeader onClose={stop} closeLabel={t("common.close")}>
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
          {setup.state && setup.state.status !== "done" ? (
            <SetupRenderer
              state={setup.state}
              busy={setup.busy}
              error={setup.error}
              onSubmit={(answers) => {
                // An answer is the guardian's own step, so the page it leads
                // to opens by itself.
                clicked.current = true;
                return setup.submit(answers);
              }}
              onCancel={stop}
              onRetry={() => setup.start(true)}
              labels={{ submit: t("common.connect") }}
              plain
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

const RUNNING_POLL_MS = 2000;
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
