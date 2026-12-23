import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpRight } from "lucide-react";
import { toast } from "sonner";
import { Spinner } from "@rome-os/ui/spinner";
import { ConnectionBrandBadge } from "@/components/brand-icons/connection-badges";
import { AddressForm } from "@/components/connections/address-form";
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
 * opens a dialog. With `inDialog` the dialog stays open for all of it, and with
 * `byAddress` it first asks which service to connect, or with `again` where the
 * service is now. A setup that fails goes back to that question. When the setup connects, a toast says
 * so and the refreshed list moves the tile to Connected.
 */
export function TileConnect({
  service,
  name,
  start,
  again = false,
  byAddress = false,
  address: startingAddress = "",
  inDialog = byAddress,
  host,
  mark,
  label,
  prominent = false,
  pageArrow = true,
  resume,
  onConnected,
  cancelOnLeave = false,
  chatId,
  onRefresh,
  onFlash,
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
  /** `start` takes a service's address, which the dialog asks for first. A
   *  service being added goes by its host from then on, in place of `name`,
   *  which until then is the whole of the button's words. */
  byAddress?: boolean;
  /** The address the dialog starts from. */
  address?: string;
  /** Keeps the dialog open from the click until the setup ends, so the wait for
   *  a sign-in page says what to do and opens the page again. */
  inDialog?: boolean;
  /** The host of the service that connects again. */
  host?: string;
  /** The dialog's mark, in place of the brand of `service`. */
  mark?: ReactNode;
  /** The button's words, in place of Connect or Reconnect. */
  label?: string;
  /** Draws Connect as the page's main action. */
  prominent?: boolean;
  /** Marks Connect with an arrow when a page opens once connecting is done.
   *  The list turns it off, so its tiles all show the same button. */
  pageArrow?: boolean;
  /** A setup still running from before, such as one started before a reload,
   *  to show again in place of Connect. */
  resume?: string;
  /** Called with the account the setup connected, in place of refreshing. */
  onConnected?: (connectionId: string | null) => void;
  /** Cancel the setup when the tile goes away, or its dialog closes before the
   *  setup answers, so nothing changes after the guardian left. */
  cancelOnLeave?: boolean;
  /** The chat that asked for the account, which Rome tells once it connects. */
  chatId?: string;
  onRefresh: () => void;
  onFlash: (message: string) => void;
}) {
  const { t } = useTranslation("settings");
  const moves = again && byAddress;
  const againLabel = t(moves ? "connections.addByUrl.changeOf" : "connections.reconnectService", {
    name,
  });
  const after = PAGE_AFTER_CONNECT[service];
  // A page to open once connecting is done (Discord's page that adds Rome's
  // bot to a server), reserved in the click so the browser allows it.
  const pageAfter = useRef<PlatformPage | null | undefined>(undefined);
  // The page the browser would not open by itself, offered as a link instead.
  const [blockedPage, setBlockedPage] = useState<string | null>(null);
  // Whether the guardian pressed Connect, so only their own setup opens pages
  // or the dialog.
  const [started, setStarted] = useState(resume !== undefined);
  // Whether this setup began with the guardian's own click on Connect.
  const clicked = useRef(false);
  // Setups the guardian closed stay closed, also across a next Connect, even
  // when the list names one late: the list is a snapshot, not the runner.
  const closed = useRef(new Set<string>());
  const live = resume !== undefined && !closed.current.has(resume) ? resume : undefined;
  const [dialog, setDialog] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  // The address the guardian last sent, and why connecting it failed.
  const [address, setAddress] = useState<string | null>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const addressHost = address === null ? null : hostOf(address);
  // The name the guardian gave the service they add.
  const [given, setGiven] = useState<string | null>(null);
  const shownName = again ? name : (given ?? addressHost ?? name);
  // A start can answer "done" to a callback from before the address was set.
  const latestName = useRef(shownName);
  latestName.current = shownName;

  const setup = useSetup({
    idOrKind: service,
    grant: "",
    startAt: start,
    activeCid: live,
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

  // A running setup the page learned of after the tile mounted shows too,
  // once the runner takes it up (it skips one the guardian closed).
  useEffect(() => {
    if (live !== undefined && setup.cid === live) setStarted(true);
  }, [live, setup.cid]);

  // Says the account connected, and opens the page that follows connecting.
  // Runs once the tile is gone too, so it reads nothing of the tile's state.
  const announce = () => {
    // One toast per service, though a re-attached tile and a follower both
    // hear the same setup finish.
    toast.success(t("connections.connectedTo", { name: latestName.current }), {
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
  // A form answered with a page to go to (Shopify's store, then its sign-in)
  // leaves the dialog for the wait beside the button, which offers the page
  // when the browser would not open it. The setup keeps running.
  useEffect(() => {
    if (asks) setDialog(true);
    else if (platformPage && !inDialog) setDialog(false);
  }, [asks, platformPage, inDialog]);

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
    setStarted(false);
    setDialog(false);
    setBlockedPage(null);
    if (cid) closed.current.add(cid);
    if (resume !== undefined) closed.current.add(resume);
    reset();
  }, [reset, resume, cid]);
  useEffect(() => {
    if (!ended) return;
    close();
    if (!failure) return;
    if (byAddress) {
      setRefusal(failure);
      setDialog(true);
    } else onFlash(failure);
  }, [ended, failure, byAddress, onFlash, close]);
  // The tile goes back to Connect, and the page reads its list again, as it
  // learns of the connection only from there.
  useEffect(() => {
    if (!handedOff) return;
    setHandedOff(false);
    close();
    onRefresh();
  }, [handedOff, close, onRefresh]);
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
    if (byAddress) {
      setAddress(null);
      setGiven(null);
      setRefusal(null);
      setDialog(true);
      return;
    }
    begin();
  };
  const begin = (to?: string) => {
    // The page after connecting is for a first connect only (Discord's add to
    // a server); Reconnect skips it, as the detail page does.
    if (after && !again) pageAfter.current = after.reserve();
    opened.current = null;
    clicked.current = true;
    setBlockedPage(null);
    setStarted(true);
    if (inDialog) setDialog(true);
    setup.start(again, to);
  };
  // Closes the tile at once, even when the setup is already gone. The cancel
  // goes around the runner, so its late answer cannot land on a next Connect.
  // Connect waits for it: a start that reached the server first would rejoin
  // the setup being cancelled, and the cancel would then end it.
  const cancel = async () => {
    close();
    if (!cid) return;
    setCancelling(true);
    // A failed cancel is read back: the setup may be gone, over, or still live.
    const ended =
      (await cancelSetup(cid).catch(() => null)) ??
      (await readSetupState(cid).catch(() => undefined));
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

  const names =
    state?.status === "awaiting-input" && state.form.id?.startsWith("added_service_name") === true;
  const asksAddress = byAddress && (state === null || ended);
  const waiting = started && !dialog && (setup.busy || (state !== null && !asks));
  // A setup taken up again offers no start until its first state lands, so a
  // click cannot start a second one beside it.
  const resuming = started && setup.cid !== null && state === null && !setup.busy;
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
                {t("connections.openPlatform", { name: shownName })}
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
      ) : (
        <Button
          type="button"
          size={prominent ? "md" : "sm"}
          variant={prominent ? "default" : "outline"}
          className="shrink-0"
          onClick={connect}
          disabled={cancelling || resuming}
          aria-label={
            label ??
            (again ? againLabel : byAddress ? name : t("connections.connectService", { name }))
          }
        >
          {label ??
            (moves
              ? t("connections.addByUrl.change")
              : again
                ? t("channels.reconnect")
                : byAddress
                  ? name
                  : t("common.connect"))}
          {pageArrow && after && !again && <ArrowUpRight data-icon="inline-end" aria-hidden />}
        </Button>
      )}
      <Dialog
        open={dialog}
        onClose={stop}
        size="sm"
        // It takes the focus itself while its content changes under it.
        className="outline-none"
        initialFocusRef={asksAddress ? addressInput : undefined}
      >
        <DialogHeader onClose={stop} closeLabel={t("common.close")}>
          <div className="flex items-center gap-3">
            {mark ?? <ConnectionBrandBadge connection={service} />}
            <DialogTitle>
              {again
                ? againLabel
                : asksAddress
                  ? name
                  : names
                    ? t("connections.addByUrl.nameIt")
                    : t("connections.connectService", { name: shownName })}
            </DialogTitle>
          </div>
        </DialogHeader>
        <DialogBody>
          {asksAddress ? (
            <AddressForm
              inputRef={addressInput}
              initial={address ?? startingAddress}
              host={again ? host : undefined}
              busy={setup.busy}
              error={setup.error ?? refusal}
              onSubmit={(to) => {
                setAddress(to);
                setRefusal(null);
                begin(to || undefined);
              }}
              onCancel={stop}
            />
          ) : inDialog && !asks ? (
            <ConnectWait
              host={addressHost ?? host ?? name}
              page={platformPage}
              blocked={blockedPage !== null}
              error={setup.error}
              onCancel={stop}
            />
          ) : setup.state && setup.state.status !== "done" ? (
            <SetupRenderer
              state={setup.state}
              busy={setup.busy}
              error={setup.error}
              onSubmit={(answers) => {
                // An answer is the guardian's own step, so the page it leads
                // to opens by itself.
                clicked.current = true;
                if (names) setGiven(answers.name?.trim() || null);
                return setup.submit(answers);
              }}
              onCancel={stop}
              onRetry={() => setup.start(true)}
              labels={{ submit: t(names ? "connections.addByUrl.done" : "common.connect") }}
              plain
            />
          ) : null}
        </DialogBody>
      </Dialog>
    </>
  );
}

/** The wait inside the dialog: for the service to answer, or for the guardian to
 *  sign in on its page, which they can open again. */
function ConnectWait({
  host,
  page,
  blocked,
  error,
  onCancel,
}: {
  host: string;
  /** The sign-in page, while the setup waits for it. */
  page: string | null;
  /** The browser did not open the page. */
  blocked: boolean;
  error: string | null;
  onCancel: () => void;
}) {
  const { t } = useTranslation("settings");
  return (
    <div className="space-y-3" role="status">
      {error && !page ? null : (
        <p className="flex items-start gap-2 text-ui text-foreground wrap-anywhere">
          {blocked ? null : <Spinner size="sm" className="mt-1 shrink-0" />}
          {page
            ? t(
                blocked ? "connections.addByUrl.signInBlocked" : "connections.addByUrl.signInOpen",
                { host },
              )
            : t("connections.addByUrl.waiting", { host })}
        </p>
      )}
      {error ? <p className="text-aux text-destructive-fg">{error}</p> : null}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        <Button type="button" variant="outline" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        {page ? (
          <Button asChild variant={blocked ? "default" : "outline"}>
            <a href={page} target="_blank" rel="noreferrer">
              {t(blocked ? "connections.addByUrl.openPage" : "connections.addByUrl.openPageAgain")}
            </a>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The part of an address that may be shown, as the rest can hold a key. */
function hostOf(address: string): string | null {
  // Rome adds the https:// that a pasted address lacks.
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`;
  return (URL.canParse(url) && new URL(url).host) || null;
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
