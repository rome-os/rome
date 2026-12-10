import type { CommentPart } from "@rome/api-types/chat";
import Markdown from "@/components/chat/ChatMarkdown";
import { CommentQuotes } from "./CommentQuotes";

/**
 * A comment as its message shows it (docs/domains/chats.md#comment): the
 * quotes, one per message, and the note under them. It sits at the top of the
 * bubble, under the reply's quote. The quotes' bar sets them apart from the
 * note, and the note is what the guardian wrote, so it renders as the message's
 * own text does, at the message type rather than the transcript's UI size.
 */
export function SentComment({ part }: { part: CommentPart }) {
  return (
    <div data-comment data-quote-skip className="mb-2 flex min-w-0 flex-col gap-1 last:mb-0">
      <CommentQuotes
        quotes={part.quotes.map(({ text, ...quote }) => ({ ...quote, quote: text }))}
        lines={2}
      />
      {part.note ? (
        <Markdown className="min-w-0 text-foreground" compact={false} preserveSoftBreaks>
          {part.note}
        </Markdown>
      ) : null}
    </div>
  );
}
