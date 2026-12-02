import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

/** The suggestions a blank Concierge chat offers, the same for everyone. */
const STARTERS = ["life", "work", "trip"] as const;

/**
 * What a blank Concierge chat shows before its first message on the
 * composer's edge, right above it. The main chat offers three suggestions:
 * picking one puts its full message in the composer, unsent. A topic chat
 * offers none, and a new one's draft shows `folders`, its working folders,
 * there instead. The welcome is the header's status capsule (see `Chat`).
 */
export function ConciergeEmptyState({
  onStart,
  suggestions = true,
  folders,
}: {
  onStart: (prompt: string) => void;
  suggestions?: boolean;
  folders?: ReactNode;
}) {
  const { t } = useTranslation("chat");
  return (
    <div className="flex flex-1 flex-col justify-end px-3 md:px-6">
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
