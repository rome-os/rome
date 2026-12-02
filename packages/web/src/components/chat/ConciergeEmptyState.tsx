import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** The suggestions a blank Concierge chat offers, the same for everyone. */
const STARTERS = ["life", "work", "trip"] as const;

/**
 * What a blank Concierge chat shows before its first message on the
 * composer's edge, right above it. The main chat offers three suggestions:
 * picking one puts its full message in the composer, unsent. A topic chat
 * offers none, and a new one's draft shows `folders`, its working folders,
 * there instead, under `greeting`. With a greeting, from `md` up it takes only
 * its own height, so Chat can center it with the composer
 * (`centerDraftComposer`). The welcome is the header's status capsule (see `Chat`).
 */
export function ConciergeEmptyState({
  onStart,
  suggestions = true,
  folders,
  greeting,
}: {
  onStart: (prompt: string) => void;
  suggestions?: boolean;
  folders?: ReactNode;
  greeting?: ReactNode;
}) {
  const { t } = useTranslation("chat");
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
      {suggestions ? (
        <section
          role="region"
          aria-label={t("concierge.empty.label")}
          data-concierge-empty
          className="mx-auto flex w-full max-w-5xl flex-wrap gap-2 px-1 pb-4"
        >
          {STARTERS.map((key) => (
            <Button
              key={key}
              type="button"
              variant="outline"
              size="sm"
              shape="pill"
              onClick={() => onStart(t(`concierge.empty.starters.${key}.text`))}
            >
              {t(`concierge.empty.starters.${key}.label`)}
            </Button>
          ))}
        </section>
      ) : null}
    </div>
  );
}
