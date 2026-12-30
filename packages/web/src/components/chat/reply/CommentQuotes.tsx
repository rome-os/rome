import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { thumbnailSrc } from "@/lib/asset-links";
import type { PictureQuoteSource } from "./reply-draft";
import { plainQuote } from "./reply-source";

/**
 * The quotes of a comment, one block per message, each a muted bar-led quote
 * cut to `lines` lines. A quote of a message from an automation names it first.
 * With `onQuote`, pressing a quote goes to the message it quotes, or where
 * `jumpLabel` says, such as the app a quote from an app's page came from. A `compact`
 * quote is set in the Auxiliary role, as the composer and Ask Rome show it; a
 * `message` quote takes the type of the prose around it, as a sent comment's
 * quote does (SentComment). A comment on a `picture` shows it over its name.
 */
export function CommentQuotes({
  quotes,
  picture,
  lines,
  onQuote,
  jumpLabel,
  className,
  size = "compact",
}: {
  quotes: { messageId: string; author: string; name?: string; quote: string }[];
  picture?: PictureQuoteSource;
  lines: 2 | 3;
  onQuote?: (messageId: string) => void;
  /** What pressing a quote does, read out. Defaults to going to the message. */
  jumpLabel?: string;
  className?: string;
  size?: "compact" | "message";
}) {
  const { t } = useTranslation("chat");
  return (
    <div data-quote-skip className={cn("flex min-w-0 flex-col gap-1", className)}>
      {quotes.map((quote, index) => {
        const quoteClass = cn(
          "min-w-0 border-l-2 border-border pl-2 text-muted-foreground [contain:inline-size] [.rome-bubble-on-primary_&]:border-primary-foreground/45 [.rome-bubble-on-primary_&]:text-primary-foreground/90",
          size === "compact" && "text-aux",
          // A clamped box cuts the picture off with its lines.
          picture ? "break-words" : lines === 2 ? "line-clamp-2" : "line-clamp-3",
        );
        const content = (
          <>
            {picture ? (
              <img
                src={thumbnailSrc(picture.src, 320)}
                alt=""
                className="mb-1 block max-h-32 max-w-full rounded-8 object-contain"
              />
            ) : null}
            {quote.author === "automated" ? (
              <>
                <span className="text-badge">{quote.name ?? t("senderAutomation")}</span>
                <span aria-hidden> · </span>
              </>
            ) : null}
            {plainQuote(quote.quote)}
          </>
        );
        // A comment may quote one message twice, from two of its bubbles.
        const key = `${quote.messageId}:${index}`;
        return onQuote ? (
          <button
            key={key}
            type="button"
            title={quote.quote}
            aria-label={jumpLabel ?? t("reply.jump")}
            onClick={() => onQuote(quote.messageId)}
            className={cn(
              quoteClass,
              "w-full cursor-pointer text-left outline-none transition-colors hover:text-foreground focus-visible:text-foreground",
            )}
          >
            {content}
          </button>
        ) : (
          <blockquote key={key} title={quote.quote} className={quoteClass}>
            {content}
          </blockquote>
        );
      })}
    </div>
  );
}
