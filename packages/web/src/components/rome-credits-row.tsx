import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { RomeCreditsResponse, RomeCreditsView } from "@rome/api-types/rome-credits";

import { RomeLogo } from "@/components/logo";
import { InlineSkeleton } from "@/components/inline-skeleton";
import { useRememberedHeight } from "@/hooks/use-remembered-height";

type RomeCreditsState = "inUse" | "usedUp" | "paused";

const STATE_TONE: Record<RomeCreditsState, { dot: string; text: string; bar: string }> = {
  inUse: { dot: "bg-success", text: "text-success-fg", bar: "bg-success" },
  usedUp: { dot: "bg-destructive", text: "text-destructive-fg", bar: "bg-destructive" },
  paused: { dot: "bg-warning", text: "text-warning-fg", bar: "bg-border-strong" },
};

const MICROS_PER_DOLLAR = 1_000_000;

function microsToDollars(micros: string): number {
  return Number(BigInt(micros)) / MICROS_PER_DOLLAR;
}

/** Formats a microdollar amount as US dollars, never below zero: an overrun
 *  reads as nothing left rather than a negative balance. */
export function formatCreditDollars(micros: string, locale?: string): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(
    Math.max(0, microsToDollars(micros)),
  );
}

/** Reads the account's Rome credits. Null means there are none to show;
 *  undefined means the read failed, so a caller can keep what it last knew. */
export async function readRomeCredits(): Promise<RomeCreditsView | null | undefined> {
  try {
    const res = await fetch("/api/ai-tools/rome-credits", { credentials: "include" });
    if (!res.ok) return undefined;
    const data = (await res.json()) as RomeCreditsResponse;
    return data.credits ?? null;
  } catch {
    return undefined;
  }
}

/** Whether the credits can still pay for a turn. Holds for running requests
 *  count against it, so `availableMicros` decides rather than the balance. */
export function hasUsableRomeCredits(credits: RomeCreditsView | null | undefined): boolean {
  return credits != null && credits.enabled && BigInt(credits.availableMicros) > 0n;
}

/** The row shows only while no AI account is logged in, when credits run the
 *  chats, so its state is the balance's alone. */
export function getRomeCreditsState(credits: RomeCreditsView): RomeCreditsState {
  if (!credits.enabled) return "paused";
  if (BigInt(credits.availableMicros) <= 0n) return "usedUp";
  return "inUse";
}

export function RomeCreditsRow({
  credits,
  defaultControl,
}: {
  credits: RomeCreditsView;
  /** The default-provider badge, when credits are the default. */
  defaultControl?: ReactNode;
}) {
  const { t, i18n } = useTranslation("settings");
  const state = getRomeCreditsState(credits);
  const tone = STATE_TONE[state];
  const granted = microsToDollars(credits.grantedMicros);
  const remaining = Math.max(0, microsToDollars(credits.availableMicros));
  const remainingPercent = granted > 0 ? Math.min(100, (remaining / granted) * 100) : 0;

  const { measure } = useRememberedHeight("rome-credits", "row");

  return (
    <div ref={measure} className="px-4 py-2">
      <div className="flex items-center gap-2">
        <span
          className="flex size-7 shrink-0 items-center justify-center rounded-8 bg-primary text-primary-foreground [--background:var(--primary)]"
          aria-hidden
        >
          <RomeLogo className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-ui text-foreground">{t("aiTools.romeCredits.name")}</p>
            <span className={`inline-flex items-center gap-1 text-aux ${tone.text}`}>
              <span className={`size-1.5 rounded-full ${tone.dot}`} />
              {t(`aiTools.romeCredits.status.${state}` as const)}
            </span>
          </div>
        </div>
        {defaultControl ? <div className="shrink-0">{defaultControl}</div> : null}
        <div className="ml-auto shrink-0 text-right">
          <span className={`text-title ${state === "usedUp" ? tone.text : "text-foreground"}`}>
            {formatCreditDollars(credits.availableMicros, i18n.language)}
          </span>
          <p className="text-aux text-muted-foreground">
            {t("aiTools.romeCredits.ofGranted", {
              amount: formatCreditDollars(credits.grantedMicros, i18n.language),
            })}
          </p>
        </div>
      </div>
      <div
        className="mt-2 mb-1 h-1.5 rounded-full bg-border-subtle"
        role="meter"
        aria-label={t("aiTools.romeCredits.meterLabel")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(remainingPercent)}
      >
        <div
          className={`h-full rounded-full ${tone.bar}`}
          style={{ width: `${remainingPercent}%` }}
        />
      </div>
    </div>
  );
}

/** The row while the balance loads, at the loaded row's height. */
export function RomeCreditsRowSkeleton() {
  const { placeholder } = useRememberedHeight("rome-credits", "row");
  return (
    <div aria-hidden className="px-4 py-2" style={placeholder}>
      <div className="flex items-center gap-2">
        <InlineSkeleton className="size-7 shrink-0" />
        <p className="min-w-0 flex-1 text-ui">
          <InlineSkeleton className="h-3.5 w-24" />
        </p>
        <div className="ml-auto shrink-0 text-right">
          <p className="text-title">
            <InlineSkeleton className="h-4 w-14" />
          </p>
          <p className="text-aux">
            <InlineSkeleton className="h-3 w-20" />
          </p>
        </div>
      </div>
      <div className="mt-2 mb-1 h-1.5 rounded-full bg-border-subtle" />
    </div>
  );
}
