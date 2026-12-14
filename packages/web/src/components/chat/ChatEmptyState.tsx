import { AppWindow } from "lucide-react";
import { useTranslation } from "react-i18next";
import { QuickEntryGrid } from "@/components/chat/QuickEntryGrid";
import { RomeLogo } from "@/components/logo";
import { cn } from "@/lib/utils";
import type { ResolvedRomeNewsItem } from "@rome-os/rome-web-components/news-item/schema";

export interface ChatEmptyStateProps {
  /** The signed-in person's name, or "" when they have none. */
  name: string;
  quickEntries: ResolvedRomeNewsItem[];
  onActivateQuickEntry: (entry: ResolvedRomeNewsItem) => void;
  /**
   * From `md` up, sit at the bottom of the area so the greeting hugs the
   * composer, which Chat centers with it (see `centerDraftComposer`).
   */
  hugComposer?: boolean;
}

/**
 * The logo, a hello to the signed-in person by first name, and a headline: the top of
 * a blank draft, both a new chat's and a new topic chat's. An app main chat's
 * shows its app's icon in place of the logo: `iconUrl`, or a plain tile while
 * the app has none.
 */
export function DraftGreeting({
  name,
  headline,
  iconUrl,
}: {
  name: string;
  headline: string;
  iconUrl?: string | null;
}) {
  const { t } = useTranslation("chat");
  const firstName = name.trim().split(/\s+/)[0];
  const greeting = firstName
    ? t("empty.greeting", { name: firstName })
    : t("empty.greetingFallback");
  return (
    <header className="max-w-3xl">
      {iconUrl !== undefined ? (
        iconUrl ? (
          <img
            src={iconUrl}
            alt=""
            aria-hidden
            data-draft-app-icon
            className="rome-empty-rise h-9 w-9 rounded-8 object-cover shadow-1"
            style={{ animationDelay: "80ms" }}
          />
        ) : (
          <span
            aria-hidden
            data-draft-app-icon
            className="rome-empty-rise flex h-9 w-9 items-center justify-center rounded-8 bg-surface-muted text-subtle-foreground shadow-1"
            style={{ animationDelay: "80ms" }}
          >
            <AppWindow className="size-5" />
          </span>
        )
      ) : (
        <RomeLogo
          className="rome-empty-rise h-9 w-9 text-foreground"
          style={{ animationDelay: "80ms" }}
          aria-hidden
        />
      )}
      <p
        className="rome-empty-rise mt-5 text-display text-muted-foreground"
        style={{ animationDelay: "140ms", fontOpticalSizing: "auto" }}
      >
        {greeting}
      </p>
      <h1
        className="rome-empty-rise mt-1 font-serif text-[2.65rem] font-normal leading-[1.05] tracking-[-0.025em] text-foreground md:text-[3.35rem]"
        style={{ animationDelay: "200ms", fontOpticalSizing: "auto" }}
      >
        {headline}
      </h1>
    </header>
  );
}

/**
 * The draft chat's home content. It brings no scroller or composer of its own:
 * Chat renders it inside its transcript scroller, above the composer floor.
 */
export function ChatEmptyState({
  name,
  quickEntries,
  onActivateQuickEntry,
  hugComposer = false,
}: ChatEmptyStateProps) {
  const { t } = useTranslation("chat");
  return (
    <main
      className={cn(
        "mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-6 py-12",
        hugComposer && "md:flex-auto md:justify-end md:pb-8 md:pt-0",
      )}
    >
      <DraftGreeting name={name} headline={t("empty.headline")} />

      {quickEntries.length > 0 ? (
        <section className="rome-empty-rise mt-12" style={{ animationDelay: "320ms" }}>
          <h2 className="mb-3 text-aux text-foreground">{t("empty.romeNews")}</h2>
          <QuickEntryGrid entries={quickEntries} onActivate={onActivateQuickEntry} />
        </section>
      ) : null}
    </main>
  );
}
