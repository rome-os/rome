import type { ReactNode } from "react";
import { useQuoteScope } from "./quote-scope";
import type { ReplySource } from "./reply-source";

/** Marks `children` as the text of `source` for Ask Rome, in a wrapper that draws no box. */
export function QuoteScope({
  source,
  children,
}: {
  source: ReplySource | null;
  children: ReactNode;
}) {
  const scope = useQuoteScope(source);
  return (
    <div ref={scope} className="contents">
      {children}
    </div>
  );
}
