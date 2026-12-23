import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConciergeChatSettings } from "@rome/api-types/concierge";
import { getChatSettings } from "@/lib/chat-api";
import { LayerLink, QuickListNote, QuickListSkeleton } from "./QuickListParts";

/**
 * A Concierge chat's memory file in the quick bar's layer, read only. Its foot
 * leads to the Memory page, which edits it (docs/domains/chats.md#chat-memory).
 */
export function ChatMemoryLayer({ chatId, onLeave }: { chatId: string; onLeave: () => void }) {
  const { t } = useTranslation("chat");
  const [read, setRead] = useState<{ memory: ConciergeChatSettings["memory"] } | "failed" | null>(
    null,
  );
  useEffect(() => {
    let cancelled = false;
    getChatSettings(chatId).then(
      ({ memory }) => {
        if (!cancelled) setRead({ memory });
      },
      () => {
        if (!cancelled) setRead("failed");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [chatId]);

  if (read === null) return <QuickListSkeleton label={t("chatSettings.memory")} />;
  if (read === "failed") {
    return <QuickListNote>{t("concierge.quickBar.memoryLoadFailed")}</QuickListNote>;
  }
  const { memory } = read;
  if (!memory?.content) return <QuickListNote>{t("chatSettings.noMemory")}</QuickListNote>;
  return (
    <>
      <div
        // The keyboard scrolls it.
        tabIndex={0}
        role="region"
        aria-label={t("chatSettings.memory")}
        className="min-h-0 overflow-y-auto overscroll-contain px-3 py-3 text-ui break-words whitespace-pre-wrap text-foreground outline-none"
        data-chat-memory
      >
        {memory.content.trim()}
      </div>
      <LayerLink to={`/${memory.path}`} onClick={onLeave}>
        {t("concierge.quickBar.editMemory")}
      </LayerLink>
    </>
  );
}
