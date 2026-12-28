import { useTranslation } from "react-i18next";
import { ChatNotice } from "@/components/chat/ChatNotice";
import { callTime } from "@/lib/voice-conversation/call-time";

/** The line a voice conversation leaves in its chat: that it took place, and how long. */
export function VoiceCallNotice({ seconds, className }: { seconds: number; className?: string }) {
  const { t } = useTranslation("chat");
  return (
    <ChatNotice className={className}>
      <span className="tabular-nums">
        {t("voiceConversation.took", { time: callTime(seconds) })}
      </span>
    </ChatNotice>
  );
}
