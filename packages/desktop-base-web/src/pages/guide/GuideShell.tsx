import type { ReactNode } from "react";
import { Check, Languages, Loader2 } from "lucide-react";

import appIcon from "@/assets/app-icon.png";
import { Button } from "@/components/ui/button";
import { type DesktopLocale, romeApi } from "@/lib/rome-api";
import { cn } from "@/lib/utils";
import { guideMessages, localeNames } from "./guide-messages";

export type StepId = "signIn" | "rome" | "mac";
export type StepView = { id: StepId; label: string; state: "done" | "current" | "todo" };

/** The Dock icon: the app's own artwork in the macOS rounded square. */
export function AppIcon({ size }: { size: number }) {
  return (
    <img
      src={appIcon}
      alt=""
      width={size}
      height={size}
      className="shadow-[0_1px_2px_rgb(0_0_0/0.12),0_6px_16px_-4px_rgb(0_0_0/0.18)] ring-1 ring-black/5"
      style={{ borderRadius: size * 0.225 }}
    />
  );
}

function StepMark({ state, n }: { state: StepView["state"]; n: number }) {
  return (
    <span
      className={cn(
        "grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold tabular-nums",
        state === "current" && "bg-primary text-primary-foreground",
        state === "done" && "bg-background text-foreground dark:bg-muted",
        state === "todo" && "border text-muted-foreground",
      )}
    >
      {state === "done" ? <Check className="size-3" strokeWidth={3} aria-hidden="true" /> : n}
    </span>
  );
}

function Stepper({ steps }: { steps: StepView[] }) {
  return (
    <ol className="flex items-center gap-3 text-sm">
      {steps.map((step, index) => (
        <li key={step.id} className="flex items-center gap-3">
          {index > 0 && <span className="h-px w-10 bg-border" aria-hidden="true" />}
          <span
            className={cn(
              "flex items-center gap-2",
              step.state === "todo" ? "text-muted-foreground" : "text-foreground",
            )}
            aria-current={step.state === "current" ? "step" : undefined}
          >
            <StepMark state={step.state} n={index + 1} />
            <span className={cn("max-w-48 truncate", step.state === "current" && "font-medium")}>
              {step.label}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function LanguagePicker({ locale }: { locale: DesktopLocale }) {
  const t = guideMessages[locale];
  return (
    <label className="app-no-drag inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <Languages className="size-3.5" aria-hidden="true" />
      <span className="sr-only">{t.language}</span>
      <select
        className="cursor-pointer appearance-none bg-transparent pr-1 outline-none hover:text-foreground"
        value={locale}
        onChange={(event) => {
          romeApi.locale.set(event.target.value as DesktopLocale).catch(console.error);
        }}
      >
        {(Object.keys(localeNames) as DesktopLocale[]).map((value) => (
          <option key={value} value={value}>
            {localeNames[value]}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * The guide's frame: a tinted window, the steps across the top, and the step's
 * content on one card. Waiting, errors and permissions all sit on that card.
 */
export function GuideShell({
  locale,
  steps,
  wide,
  footnote,
  children,
}: {
  locale: DesktopLocale;
  /** Left out for a later launch that cannot reach its Rome. */
  steps?: StepView[];
  wide?: boolean;
  footnote?: ReactNode;
  children: ReactNode;
}) {
  const t = guideMessages[locale];
  return (
    <div
      lang={locale}
      className="flex h-screen flex-col bg-muted text-foreground dark:bg-background"
    >
      <div className="app-drag fixed inset-x-0 top-0 z-40 h-12" aria-hidden="true" />
      {/* The steps sit in the title bar, between the window buttons and Settings. */}
      <header className="relative z-50 flex h-12 shrink-0 items-center justify-end px-3">
        {steps && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <Stepper steps={steps} />
          </div>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="app-no-drag text-muted-foreground hover:text-foreground"
          onClick={() => {
            romeApi.settings.openWindow().catch(console.error);
          }}
        >
          {t.settings}
        </Button>
      </header>
      <main className="flex min-h-0 flex-1 flex-col items-center overflow-auto px-8 py-4">
        <div className="my-auto flex w-full flex-col items-center">
          <div
            className={cn(
              "w-full rounded-2xl border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_8px_24px_-8px_rgb(0_0_0/0.08)]",
              wide ? "max-w-[620px] px-8 pb-6 pt-7" : "max-w-[460px] p-10",
            )}
          >
            {children}
          </div>
          {footnote && (
            <p className="mt-4 w-full max-w-[460px] text-center text-xs text-muted-foreground">
              {footnote}
            </p>
          )}
        </div>
      </main>
      <footer className="flex shrink-0 justify-center pb-5">
        <LanguagePicker locale={locale} />
      </footer>
    </div>
  );
}

export function Heading({ children, busy }: { children: ReactNode; busy?: boolean }) {
  return (
    <h1 className="flex items-center gap-2.5 text-2xl font-semibold tracking-tight">
      {busy && (
        <Loader2
          className="size-5 shrink-0 animate-spin text-muted-foreground"
          aria-hidden="true"
        />
      )}
      {children}
    </h1>
  );
}

export function Body({ children, tone }: { children?: ReactNode; tone?: "error" }) {
  if (!children) return null;
  return (
    <p
      className={cn(
        "mt-2 text-sm leading-relaxed",
        tone === "error" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {children}
    </p>
  );
}

/** The card's buttons share its width. */
export function Actions({ children }: { children: ReactNode }) {
  return <div className="mt-7 flex items-center gap-2 [&>button]:flex-1">{children}</div>;
}
