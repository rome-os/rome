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
  // Only the English is checked on arrival, so a translation may be anything.
  const words: unknown = text[aboutLanguageOf(useActiveLocale()) ?? "en"];
  return (
    <ChatNotice className={className}>
      <span className="tabular-nums">
        {typeof words === "string" && words.trim() ? words : text.en}
      </span>
    </ChatNotice>
  );
}
