import type { StatusLinePart } from "@rome/api-types/chat";
import { aboutLanguageOf } from "@rome/api-types/connection-about";
import { ChatNotice } from "@/components/chat/ChatNotice";
import { useActiveLocale } from "@/hooks/use-active-locale";

/** A status line, in the language the dashboard shows, else in English. */
export function StatusLineNotice({
  text,
  className,
}: {
  text: StatusLinePart["text"];
  className?: string;
}) {
  const language = aboutLanguageOf(useActiveLocale()) ?? "en";
  return (
    <ChatNotice className={className}>
      <span className="tabular-nums">{text[language] || text.en}</span>
    </ChatNotice>
  );
}
