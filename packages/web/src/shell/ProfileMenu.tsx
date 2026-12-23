import type { NodeThisDeviceState } from "@rome-os/node-ui";
import { clearAllChatDrafts } from "@/lib/chat-draft-storage";
import { clearAllPinnedMessages } from "@/lib/pinned-message-storage";
import { invalidateNewChatDrafts } from "@/lib/new-chat-draft-storage";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  ArrowLeftRight,
  LayoutDashboard,
  LogOut,
  MessageSquarePlus,
  Settings,
  UserRound,
} from "lucide-react";
import { toast } from "sonner";
import { ShareFeedbackDialog } from "@/components/share-feedback";
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ComputerUseGrantHint } from "@/components/computer-use-grant-hint";
import { useComputerUseGrant } from "@/hooks/use-computer-use-grant";
import { useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { useHasOtherRomes } from "@/hooks/use-other-romes";
import { useThisDevice } from "@/hooks/use-this-device";
import { clearExplicitAppLanguage } from "@/i18n";
import { cancelAccountSwitch, markAccountSwitch, takeFailedSwitch } from "@/lib/account-switch";
import { beginCloudLogin } from "@/lib/cloud-login";
import { markSignedOut } from "@/lib/login-autostart";
import { desktopAccount, desktopPlatformContext, syncDesktopLocale } from "@/lib/electron-shell";
import { fetchJson } from "@/lib/fetch-json";
import { SwitchRomeItem } from "./SwitchRomeItem";

/** The dot's color per state of this computer. A disabled computer has no dot, and a connecting one pulses. */
const DOT_CLASS: Record<Exclude<NodeThisDeviceState, "disabled">, string> = {
  connected: "bg-success",
  connecting: "bg-warning motion-safe:animate-pulse",
  offline: "bg-subtle-foreground",
};

// The signed-in identity anchor at the sidebar bottom: the Rome Cloud avatar
// when available, with initials as the local/password fallback. It opens the
// account menu (Settings, Feedback, Rome Cloud, Switch Rome, Log out). Password and cloud guardians
// still resolve to the same guardian identity; only the bound Cloud profile
// supplies a picture. In the Mac app it also carries this computer: its state
// beside the avatar, a dot on the bare rail and words under the name on the
// labelled one, and the Let Rome use this Mac switch in the menu.
export function ProfileMenu({
  labelled = false,
  tooltipSide = "top",
}: {
  /** The rail shows names, so the name and this computer's state fit beside the avatar. */
  labelled?: boolean;
  tooltipSide?: "top" | "right";
}) {
  const { t } = useTranslation("common");
  const navigate = useNavigate();
  const { data: identity } = useDashboardIdentity();
  const device = useThisDevice();
  // With this computer on, a missing macOS grant adds Grant access beside the switch.
  const computerUse = useComputerUseGrant();
  const needsGrant = Boolean(device && device.state !== "disabled" && computerUse?.needsGrant);
  const [signingOut, setSigningOut] = useState(false);
  // In the Mac app the session is the app's: signing out is the app's own sign-out,
  // and another account means signing out there first.
  const [macAccount] = useState(desktopAccount);
  const [switching, setSwitching] = useState(false);
  // The person is back as the account they left, so they are told why.
  useEffect(() => {
    const failed = takeFailedSwitch();
    if (failed)
      toast.error(t(`profile.switchAccount${failed === "refused" ? "Refused" : "Error"}`));
  }, [t]);
  // The dialog lives outside the menu: selecting an item closes the dropdown,
  // which would unmount a dialog rendered inside it.
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const closeMenu = useCallback(() => setOpen(false), []);
  const [tipOpen, setTipOpen] = useState(false);
  // Closing the menu hands focus back to the trigger, and a focus-opened tooltip would flash
  // right after. The flag holds until the pointer crosses the trigger's edge or focus leaves it.
  const refocused = useRef(false);
  const statusId = useId();

  // The guardian's row is their name: the role goes without saying on their
  // own instance. A guardian with no name is shown by their email, so the
  // account is always told. With neither there is no header, and the avatar
  // shows the generic person icon. A visitor keeps the role under their email.
  const guardianEmail = identity?.kind === "guardian" ? (identity.email ?? null) : null;
  const title =
    identity?.kind === "guardian"
      ? (identity.displayName ?? guardianEmail)
      : identity?.kind === "visitor"
        ? identity.email
        : null;
  // The email tells two accounts of one person apart, so the guardian's row shows it too.
  const subtitle =
    identity?.kind === "visitor"
      ? t("profile.visitor")
      : guardianEmail !== title
        ? guardianEmail
        : null;
  const canSwitchAccount =
    !macAccount &&
    (identity?.kind === "guardian" || identity?.kind === "visitor") &&
    identity.canSwitchAccount === true;
  const cloudDashboardUrl =
    identity?.kind === "guardian" || identity?.kind === "visitor"
      ? identity.cloudDashboardUrl
      : undefined;
  // The Mac app switches Rome from its own menu.
  const cloudOrigin = cloudDashboardUrl && !macAccount ? new URL(cloudDashboardUrl).origin : null;
  const hasOtherRomes = useHasOtherRomes(cloudOrigin);
  const initial = title?.trim().charAt(0).toUpperCase() ?? "";
  const avatarUrl =
    identity?.kind === "guardian" || identity?.kind === "visitor" ? identity.avatarUrl : null;

  const state = device ? device.state : null;
  const wide = labelled && device != null;
  // An app that always connects reports the connection apart from the switch.
  const stateLabel = !device
    ? null
    : device.connection && device.computerUse === false
      ? t(`thisComputer.tooltip.limited.${device.connection}`)
      : t(`thisComputer.tooltip.${device.state}`, { context: desktopPlatformContext() });

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    if (macAccount) {
      // Confirmed, the app signs out of Rome Cloud and restarts.
      const confirmed = await macAccount.signOut().catch(() => false);
      if (!confirmed) setSigningOut(false);
      return;
    }
    try {
      await fetchJson<{ success: boolean }>("/api/auth/logout", {
        method: "POST",
        fallback: t("profile.signOutError"),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("profile.signOutError"));
      setSigningOut(false);
      return;
    }
    // Full navigation, not a client-side route: it drops every cached query
    // holding this user's data along with the rest of the JS state.
    clearExplicitAppLanguage();
    void syncDesktopLocale(null);
    invalidateNewChatDrafts();
    clearAllChatDrafts();
    clearAllPinnedMessages();
    markSignedOut();
    window.location.assign("/login");
  }

  // Rome Cloud lists the accounts and signs the chosen one in over this
  // session. Until then this session stays, so backing out changes nothing.
  async function switchAccount() {
    if (switching || !identity) return;
    setSwitching(true);
    markAccountSwitch(identity);
    const result = await beginCloudLogin({ chooseAccount: true });
    if (!result.ok) {
      cancelAccountSwitch();
      toast.error(t("profile.switchAccountError"));
      setSwitching(false);
    }
  }

  // Back from Rome Cloud's account list, or from another Rome, can restore this
  // page as it was left, with the item still disabled or the menu still open.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setOpen(false);
      cancelAccountSwitch();
      setSwitching(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  const avatar = (
    <Avatar>
      {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-primary/15 text-primary-text">
        {initial || <UserRound className="size-4" aria-hidden />}
      </AvatarFallback>
      {!wide && state && state !== "disabled" ? (
        <AvatarBadge data-slot="computer-dot" className={DOT_CLASS[state]} />
      ) : null}
    </Avatar>
  );

  const resetRefocus = () => {
    refocused.current = false;
  };
  const trigger =
    wide && state ? (
      <button
        type="button"
        aria-label={t("profile.menuLabel")}
        aria-describedby={statusId}
        className="flex min-h-[var(--control-min-h)] min-w-0 flex-1 items-center gap-2 rounded-full pr-1 pl-0 text-left outline-1 outline-offset-0 outline-transparent transition-colors hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50 data-[state=open]:bg-surface-hover"
      >
        {avatar}
        <span className="flex min-w-0 flex-col">
          {title ? <span className="truncate text-ui text-foreground">{title}</span> : null}
          <span
            id={statusId}
            className="flex min-w-0 items-center gap-1 text-aux text-muted-foreground"
          >
            {state === "disabled" ? null : (
              <span
                aria-hidden
                data-slot="computer-dot"
                className={`size-1.5 shrink-0 rounded-full ${DOT_CLASS[state]}`}
              />
            )}
            <span className="truncate">{t(`thisComputer.status.${state}`)}</span>
          </span>
        </span>
      </button>
    ) : (
      <button
        type="button"
        aria-label={t("profile.menuLabel")}
        title={stateLabel ? undefined : (title ?? t("profile.menuLabel"))}
        onPointerEnter={resetRefocus}
        onPointerLeave={resetRefocus}
        onBlur={resetRefocus}
        className="rounded-full outline-1 outline-offset-0 outline-transparent transition hover:opacity-80 focus-visible:outline-solid focus-visible:outline-ring/50 flex min-h-[var(--control-min-h)] min-w-[var(--control-min-h)] items-center justify-center"
      >
        {avatar}
      </button>
    );

  return (
    <>
      <TooltipProvider delayDuration={150}>
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <Tooltip
            open={stateLabel != null && !wide && tipOpen && !open}
            onOpenChange={(next) => setTipOpen(next && !refocused.current)}
          >
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
            </TooltipTrigger>
            {stateLabel != null && !wide ? (
              <TooltipContent side={tooltipSide} collisionPadding={8}>
                {stateLabel}
              </TooltipContent>
            ) : null}
          </Tooltip>
          <DropdownMenuContent
            side="top"
            align="start"
            // Grant access beside the switch needs room to keep the row on one line.
            className={needsGrant ? "w-80" : "w-56"}
            onCloseAutoFocus={() => {
              refocused.current = true;
            }}
          >
            {/* The wide trigger already shows the name. */}
            {title && (!wide || subtitle) ? (
              <>
                <DropdownMenuLabel className="flex flex-col gap-1">
                  <span className="truncate text-ui text-foreground">{title}</span>
                  {subtitle ? <span className="truncate text-aux">{subtitle}</span> : null}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
              </>
            ) : null}
            {device ? (
              <>
                {/* The whole row toggles and the menu stays open, so the switch shows the result. */}
                <DropdownMenuItem
                  role="menuitemcheckbox"
                  aria-checked={device.state !== "disabled"}
                  disabled={device.busy}
                  onSelect={(event) => {
                    event.preventDefault();
                    device.onEnabledChange(device.state === "disabled");
                  }}
                  className="justify-between gap-3"
                >
                  <span className="whitespace-nowrap">
                    {t("thisComputer.label", { context: desktopPlatformContext() })}
                  </span>
                  <span className="flex items-center gap-2">
                    {needsGrant && computerUse ? (
                      <ComputerUseGrantHint onGrant={computerUse.grant} />
                    ) : null}
                    <Switch
                      size="sm"
                      checked={device.state !== "disabled"}
                      disabled={device.busy}
                      tabIndex={-1}
                      aria-hidden
                      className="pointer-events-none"
                    />
                  </span>
                </DropdownMenuItem>
                {/* Only matters while Rome may use this Mac, and an older app has no such choice. */}
                {device.state !== "disabled" && device.onKeepDisplayOnChange ? (
                  <DropdownMenuItem
                    role="menuitemcheckbox"
                    aria-checked={device.keepDisplayOn === true}
                    disabled={device.busy}
                    onSelect={(event) => {
                      event.preventDefault();
                      device.onKeepDisplayOnChange?.(!device.keepDisplayOn);
                    }}
                    className="justify-between gap-3"
                  >
                    {t("thisComputer.keepDisplayOn")}
                    <Switch
                      size="sm"
                      checked={device.keepDisplayOn === true}
                      disabled={device.busy}
                      tabIndex={-1}
                      aria-hidden
                      className="pointer-events-none"
                    />
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
              </>
            ) : null}
            <DropdownMenuItem onSelect={() => navigate("/settings")}>
              <Settings aria-hidden />
              {t("nav.settings")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setFeedbackOpen(true)}>
              <MessageSquarePlus aria-hidden />
              {t("feedback.open")}
            </DropdownMenuItem>
            {cloudDashboardUrl ? (
              <DropdownMenuItem asChild>
                <a href={cloudDashboardUrl} target="_blank" rel="noopener noreferrer">
                  <LayoutDashboard aria-hidden />
                  {t("profile.cloudDashboard")}
                </a>
              </DropdownMenuItem>
            ) : null}
            {cloudOrigin && hasOtherRomes ? (
              <SwitchRomeItem cloudOrigin={cloudOrigin} onClose={closeMenu} />
            ) : null}
            <DropdownMenuSeparator />
            {canSwitchAccount ? (
              <DropdownMenuItem
                disabled={switching}
                onSelect={(event) => {
                  event.preventDefault();
                  void switchAccount();
                }}
              >
                <ArrowLeftRight aria-hidden />
                {t("profile.switchAccount")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              variant="destructive"
              disabled={signingOut}
              onSelect={(event) => {
                // Keep the menu open while the logout request is in flight so the
                // disabled state is visible and a double-click can't fire twice.
                event.preventDefault();
                void signOut();
              }}
            >
              <LogOut aria-hidden />
              {t("profile.signOut")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>
      <ShareFeedbackDialog open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </>
  );
}
