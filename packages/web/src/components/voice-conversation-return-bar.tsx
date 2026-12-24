import { MicOff, Phone } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { loadedConciergeChatId } from "@/hooks/use-concierge";
import { HangUpIcon } from "@/components/concierge/HangUpIcon";
import { chatPath } from "@/lib/chat-session";
import { cn } from "@/lib/utils";
import { endCall, useVoiceCallSelect } from "@/lib/voice-conversation/call";

/**
 * While a voice conversation runs and no field of its chat is in sight, as
 * on another chat, Apps or Memory, or in its own chat while share mode or a
 * pane hides the field: a capsule that says so, floating under the page's
 * header, or, `inline`, as a row of the phone's header. A tap on it goes back
 * to its chat; its hang up ends it, the only End away from that chat's header
 * (another chat's field stays a plain one). Where there is nothing to go back
 * to, as in its own chat with the field hidden, or while a new topic chat's
 * conversation is still making its chat, it offers only the hang up.
 */
export function VoiceConversationReturnBar({
  className,
  inline = false,
}: {
  className?: string;
  inline?: boolean;
}) {
  const { t } = useTranslation("chat");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const muted = useVoiceCallSelect((call) => call.muted);
  // Its chat is on the page already, only out of sight: there is nowhere to go.
  const chatId = useVoiceCallSelect((call) => (call.mounted ? null : call.chatId));
  if (!useVoiceConversationReturnShown()) return null;
  return (
    <div
      data-voice-conversation-return
      className={cn(
        inline
          ? "flex justify-center"
          : "pointer-events-none fixed inset-x-0 z-30 flex justify-center px-3 md:left-[var(--rome-chat-left,0px)]",
        className,
      )}
    >
      <div className="pointer-events-auto flex min-w-0 items-center gap-1 rounded-full border border-border/60 bg-surface/95 py-1 pr-1 pl-1 shadow-10 backdrop-blur-md supports-[backdrop-filter]:bg-surface/80">
        <button
          type="button"
          disabled={!chatId}
          aria-label={t("voiceConversation.returnTo")}
          onClick={() => chatId && navigate(chatPath(chatId, loadedConciergeChatId(queryClient)))}
          className="flex min-h-[var(--control-min-h)] min-w-0 items-center gap-2 rounded-full pl-2 text-ui text-foreground"
        >
          {muted ? (
            <MicOff aria-hidden className="size-4 shrink-0 text-subtle-foreground" />
          ) : (
            <Phone aria-hidden className="size-4 shrink-0 text-primary-text" />
          )}
          <span className="truncate">{t("voiceConversation.inProgress")}</span>
          {chatId ? (
            <span className="shrink-0 rounded-full bg-primary px-3 py-1 text-primary-foreground text-ui">
              {t("voiceConversation.back")}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          aria-label={t("voiceConversation.end")}
          title={t("voiceConversation.end")}
          onClick={endCall}
          className="touch-target flex size-8 shrink-0 items-center justify-center rounded-full text-destructive hover:bg-destructive/10"
        >
          <HangUpIcon className="size-4" />
        </button>
      </div>
    </div>
  );
}

/** Whether the line shows: a conversation runs and no field of its chat is in sight. */
export function useVoiceConversationReturnShown(): boolean {
  return useVoiceCallSelect((call) => call.active && !call.attached);
}
