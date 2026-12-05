import { Pin, PinOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";
import type { ReplySource } from "@/components/chat/reply/reply-source";
import { usePinnedMessages } from "./pinned-messages";

/**
 * Pins `source` to the top of its chat, or unpins it. It renders nothing
 * where the chat takes no pins, or where `source` belongs to another session
 * than the chat's, such as a delegated agent's.
 */
export function PinMessageButton({
  source,
  onPin,
  size = "sm",
  className,
}: {
  source: ReplySource;
  /** Called after it pins or unpins, e.g. to close the row holding the button. */
  onPin?: () => void;
  size?: "xs" | "sm";
  className?: string;
}) {
  const { t } = useTranslation("chat");
  const pins = usePinnedMessages();
  if (!pins || pins.chatId !== source.sessionId || !source.text.trim()) return null;
  const pinned = pins.isPinned(source.messageId);
  return (
    <IconButton
      size={size}
      label={pinned ? t("pin.remove") : t("pin.action")}
      icon={pinned ? <PinOff /> : <Pin />}
      className={cn("text-muted-foreground hover:text-foreground", className)}
      onClick={() => {
        pins.toggle(source);
        onPin?.();
      }}
    />
  );
}
