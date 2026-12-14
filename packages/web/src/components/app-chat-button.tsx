import { MessageCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";
import { useOpenAppChat } from "@/lib/app-chat";
import { cn } from "@/lib/utils";

/**
 * The chat button on an app's own page (`/apps/:appId`), left of the app
 * actions button when there is one, and drawn like it: it opens the app's app main chat
 * (docs/domains/chats.md#app-main-chat) with the app beside it, at the page
 * it was on. On a shared app's page (`/full/apps/:appId`) it opens the
 * visitor's chat (docs/domains/chats.md#visitor-chat).
 */
export function AppChatButton({
  appId,
  appName,
  besideActions,
  onOpen,
}: {
  appId: string;
  appName: string;
  /** Whether the app actions button is there to sit beside; else it takes that corner. */
  besideActions: boolean;
  /** Opens the chat instead: a visitor's, which is no app main chat. */
  onOpen?: () => void;
}) {
  const { t } = useTranslation("apps");
  const location = useLocation();
  const openAppChat = useOpenAppChat();
  const label = t("appChat.button", { name: appName });
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-app-chat-button
      onClick={() => (onOpen ? onOpen() : openAppChat(appId, location.pathname + location.search))}
      className={cn(
        "fixed bottom-[max(var(--rome-safe-area-bottom),1rem)] z-40 flex h-10 w-10 items-center justify-center rounded-full bg-surface text-foreground shadow-4 ring-1 ring-border",
        besideActions ? "right-[4.25rem] pointer-coarse:right-[4.75rem]" : "right-4",
        "opacity-60 transition-opacity hover:opacity-100 focus-visible:opacity-100",
        "outline-1 outline-offset-0 outline-transparent focus-visible:outline-solid focus-visible:outline-ring/50",
        "pointer-coarse:h-12 pointer-coarse:w-12",
      )}
    >
      <MessageCircle aria-hidden className="size-5" />
    </button>
  );
}
