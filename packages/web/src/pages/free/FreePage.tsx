import { MessageCircleWarning } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Navigate, useLocation } from "react-router-dom";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  EmptyStateAction,
  EmptyStateIcon,
  EmptyStateTitle,
} from "@/components/ui/empty-state";
import {
  useChatListLayout,
  useLastOrdinaryChatId,
  useStoredChatListMode,
} from "@/hooks/use-chat-list-mode";
import { useChatSessionMayExist } from "@/hooks/use-chat-sessions";
import { useConciergeChat } from "@/hooks/use-concierge";
import { chatListModeOf, railChatHref } from "@/lib/chat-list-mode";
import { MAIN_CHAT_PATH } from "@/lib/chat-session";
import { FreeGrid } from "./FreeGrid";

/** The old address of the main Concierge chat. Search and state, such as a draft, ride along. */
export function MainChatRedirect() {
  const { search, state } = useLocation();
  return <Navigate to={{ pathname: MAIN_CHAT_PATH, search }} state={state} replace />;
}

/**
 * The home address opens the main chat in Concierge mode, where the rail's
 * Chat entry opens the Concierge chat last opened instead, and the last
 * ordinary chat in Chat mode, as the rail does. The chat list follows the
 * open chat, so opening the main chat here would put a guardian who left the
 * list in Chat mode back in Concierge mode. It waits for the chat list's
 * layout, so a Rome with Agent only never opens a blank ordinary chat first.
 */
export function HomeRedirect() {
  const layout = useChatListLayout();
  const stored = useStoredChatListMode();
  const lastOrdinaryChatId = useLastOrdinaryChatId();
  const lastOrdinaryChatExists = useChatSessionMayExist(lastOrdinaryChatId);
  if (layout === null) return null;
  const mode = chatListModeOf({ layout, conciergeAvailable: true, stored });
  return <Navigate to={railChatHref(mode, lastOrdinaryChatId, lastOrdinaryChatExists)} replace />;
}

function MainChatUnavailable({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation("common");
  return (
    <div className="flex h-[var(--rome-mobile-content-height)] items-center justify-center p-6 md:h-[var(--rome-viewport-height)]">
      <EmptyState role="alert">
        <EmptyStateIcon>
          <MessageCircleWarning aria-hidden />
        </EmptyStateIcon>
        <EmptyStateTitle>{t("recentChats.mainChatUnavailable")}</EmptyStateTitle>
        <EmptyStateAction>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t("recentChats.searchRetry")}
          </Button>
        </EmptyStateAction>
      </EmptyState>
    </div>
  );
}

export default function FreePage() {
  const location = useLocation();
  const hideSidebar = new URLSearchParams(location.search).get("hideSidebar") === "1";
  // `/message` names no chat: it is the signed-in person's main Concierge chat,
  // whose id is the guardian's fixed one or a visitor's own, so the server says.
  const onMainChat = location.pathname === MAIN_CHAT_PATH;
  const main = useConciergeChat();
  if (onMainChat && main.loading) return null;
  // `/message` without a main chat would open a blank chat, which is not the
  // main chat the person asked for.
  if (onMainChat && !main.chatId) return <MainChatUnavailable onRetry={main.retry} />;

  return (
    // Plain div: RomeShellLayout owns the `main` landmark. `hideSidebar` drops
    // the sidebar but keeps the layout, so this is nested either way. It fills
    // the viewport and scrolls inside, so the document keeps no scrollbar track.
    <div
      data-fills-viewport
      className={`flex min-h-0 flex-col overflow-hidden ${
        hideSidebar
          ? "h-[var(--rome-viewport-height)] pt-safe"
          : "h-[var(--rome-mobile-content-height)] md:h-[var(--rome-viewport-height)]"
      }`}
    >
      <FreeGrid sessionId={onMainChat ? (main.chatId ?? undefined) : undefined} />
    </div>
  );
}
