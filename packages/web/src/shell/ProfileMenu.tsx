import { clearAllChatDrafts } from "@/lib/chat-draft-storage";
import { invalidateNewChatDrafts } from "@/lib/new-chat-draft-storage";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { LogOut, MessageSquarePlus, Settings, UserRound } from "lucide-react";
import { toast } from "sonner";
import { ShareFeedbackDialog } from "@/components/share-feedback";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useDashboardIdentity } from "@/hooks/use-dashboard-identity";
import { clearExplicitAppLanguage } from "@/i18n";
import { syncDesktopLocale } from "@/lib/electron-shell";
import { fetchJson } from "@/lib/fetch-json";

// The signed-in identity anchor at the sidebar bottom: the Rome Cloud avatar
// when available, with initials as the local/password fallback. It opens the
// account menu (Settings, Feedback, Log out). Password and cloud guardians
// still resolve to the same guardian identity; only the bound Cloud profile
// supplies a picture.
export function ProfileMenu() {
  const { t } = useTranslation("common");
  const navigate = useNavigate();
  const { data: identity } = useDashboardIdentity();
  const [signingOut, setSigningOut] = useState(false);
  // The dialog lives outside the menu: selecting an item closes the dropdown,
  // which would unmount a dialog rendered inside it.
  const [feedbackOpen, setFeedbackOpen] = useState(false);

  // The guardian's row is just their name: the role goes without saying on
  // their own instance. With no name there is no header, and the avatar shows
  // the generic person icon. A visitor keeps the role under their email.
  const title =
    identity?.kind === "guardian"
      ? identity.displayName
      : identity?.kind === "visitor"
        ? identity.email
        : null;
  const subtitle = identity?.kind === "visitor" ? t("profile.visitor") : null;
  const initial = title?.trim().charAt(0).toUpperCase() ?? "";
  const avatarUrl =
    identity?.kind === "guardian" || identity?.kind === "visitor" ? identity.avatarUrl : null;

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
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
    window.location.assign("/login");
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t("profile.menuLabel")}
            title={title ?? t("profile.menuLabel")}
            className="rounded-full outline-none transition hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50 flex min-h-[var(--control-min-h)] min-w-[var(--control-min-h)] items-center justify-center"
          >
            <Avatar>
              {avatarUrl ? <AvatarImage src={avatarUrl} alt="" /> : null}
              <AvatarFallback className="bg-primary/15 text-primary">
                {initial || <UserRound className="size-4" aria-hidden />}
              </AvatarFallback>
            </Avatar>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="w-56">
          {title ? (
            <>
              <DropdownMenuLabel className="flex flex-col gap-1">
                <span className="truncate text-ui text-foreground">{title}</span>
                {subtitle ? <span className="truncate text-aux">{subtitle}</span> : null}
              </DropdownMenuLabel>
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
          <DropdownMenuSeparator />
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
      <ShareFeedbackDialog open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </>
  );
}
