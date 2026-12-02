import { MessageCircle } from "lucide-react";
import type { CommentPart } from "@rome/api-types/chat";
import { CommentQuotes } from "./CommentQuotes";

/**
 * A comment as its message shows it (docs/domains/chats.md#comment): the
 * quotes, one per message, and the note under them after a speech bubble. It
 * sits at the top of the bubble, under the reply's quote.
 */
export function SentComment({ part }: { part: CommentPart }) {
  return (
    <div data-comment data-quote-skip className="mb-2 flex min-w-0 flex-col gap-1">
      <CommentQuotes
        quotes={part.quotes.map(({ text, ...quote }) => ({ ...quote, quote: text }))}
        lines={3}
      />
      {part.note ? (
        <p className="flex min-w-0 items-start gap-1 whitespace-pre-wrap break-words">
          <MessageCircle
            aria-hidden
            className="mt-1 size-3.5 shrink-0 opacity-80"
            strokeWidth={1.75}
          />
          <span className="min-w-0">{part.note}</span>
        </p>
      ) : null}
    </div>
  );
}
