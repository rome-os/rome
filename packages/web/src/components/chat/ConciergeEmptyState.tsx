import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What a blank Concierge chat shows before its first message, on the
 * composer's edge, right above it: its `greeting`, and under it a new topic
 * chat's working `folders`. The main chat shows no folders. With a greeting,
 * from `md` up it takes only its own height, so Chat can center it with the
 * composer (`centerDraftComposer`).
 */
export function ConciergeEmptyState({
  folders,
  greeting,
}: {
  folders?: ReactNode;
  greeting?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-1 flex-col justify-end px-3 md:px-6",
        greeting != null && "md:flex-auto",
      )}
    >
      {/* Inset to the greeting's own edge on New chat, so the two pages match. */}
      {greeting != null ? (
        <div className="mx-auto w-full max-w-5xl px-3 pt-12 pb-10 md:pt-0">{greeting}</div>
      ) : null}
      {/* The composer floor's geometry, so the row shares its left edge. */}
      {folders ? <div className="mx-auto w-full max-w-5xl px-1 pb-4">{folders}</div> : null}
    </div>
  );
}
