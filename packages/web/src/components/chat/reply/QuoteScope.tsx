import type { ReactNode } from "react";
import { useQuoteScope } from "./quote-scope";
import type { ReplySource } from "./reply-source";

/**
 * Marks `children` as the text of `source` for Ask Rome, in a wrapper that
 * draws no box. With `answerOnly`, only the answer text in it is quoted
 * (`data-quote-text`), not narration, tools or cards.
 */
export function QuoteScope({
  source,
  answerOnly,
  children,
}: {
  source: ReplySource | null;
  answerOnly?: boolean;
  children: ReactNode;
}) {
  const scope = useQuoteScope(source, { answerOnly });
  return (
    <div ref={scope} className="contents">
      {children}
    </div>
  );
}
