import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { plainQuote } from "./reply-source";

/**
 * The quotes of a comment, one block per message, each a muted bar-led quote
 * cut to `lines` lines. A quote of a message from an automation names it first.
 */
export function CommentQuotes({
  quotes,
  lines,
  className,
}: {
  quotes: { messageId: string; author: string; name?: string; quote: string }[];
  lines: 2 | 3;
  className?: string;
}) {
  const { t } = useTranslation("chat");
  return (
    <div data-quote-skip className={cn("flex min-w-0 flex-col gap-1", className)}>
      {quotes.map((quote, index) => (
        <blockquote
          // A comment may quote one message twice, from two of its bubbles.
          key={`${quote.messageId}:${index}`}
          title={quote.quote}
          className={cn(
            "min-w-0 border-l-2 border-border pl-2 text-aux text-muted-foreground [contain:inline-size] [.rome-bubble-on-primary_&]:border-primary-foreground/40 [.rome-bubble-on-primary_&]:text-primary-foreground/[0.82]",
            lines === 2 ? "line-clamp-2" : "line-clamp-3",
          )}
        >
          {quote.author === "automated" ? (
            <>
              <span className="text-badge">{quote.name ?? t("senderAutomation")}</span>
              <span aria-hidden> · </span>
            </>
          ) : null}
          {plainQuote(quote.quote)}
        </blockquote>
      ))}
    </div>
  );
}
