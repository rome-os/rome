import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

/** The suggestions a blank Concierge chat offers, the same for everyone. */
const STARTERS = ["life", "work", "trip"] as const;

/**
 * What a blank Concierge chat, main or topic, shows before its first message: three suggestions on
 * the composer's edge, right above it. Picking one puts its full message in
 * the composer, unsent. The welcome is the header's status capsule (see
 * `Chat`). A new topic chat's draft also shows `folders`, its working folders,
 * on the row above.
 */
export function ConciergeEmptyState({
  onStart,
  folders,
}: {
  onStart: (prompt: string) => void;
  folders?: ReactNode;
}) {
  const { t } = useTranslation("chat");
  return (
    <div className="flex flex-1 flex-col justify-end px-3 md:px-6">
      {folders ? <div className="mx-auto w-full max-w-5xl px-1 pb-3">{folders}</div> : null}
      {/* The composer floor's geometry, so the suggestions share its left edge. */}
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
    </div>
  );
}
