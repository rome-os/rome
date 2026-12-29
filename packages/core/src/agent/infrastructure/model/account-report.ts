// What an account's status, usage and held refusal amount to: the
// availability the account reports. Both adapters read their provider the
// same way, so the reading lives here, beside the refusal it reads.

import {
  type ModelAccountStatus,
  type ModelAccountUsage,
  type ModelUsageWindow,
  usageWindows,
} from "../../domain/model-account.js";
import type { ModelAccountReport } from "../../domain/model-account-report.js";
import { USAGE_LIMIT_FALLBACK_MS, type UsageRefusal } from "./refused-turn.js";

function windowExhausted(window: ModelUsageWindow): boolean {
  return (
    window.remainingPercent === 0 ||
    (typeof window.usedPercent === "number" && window.usedPercent >= 100)
  );
}

const NEARLY_EXHAUSTED_PERCENT = 90;

/**
 * The reset of the window that explains a refusal that stated no end. The
 * provider's usage lags the turn it refused, so the window that ran out can
 * still read just under full. Undefined with several windows: which of them
 * ran out is then unknown.
 */
function refusingWindowReset(windows: ModelUsageWindow[]): string | undefined {
  const [only, ...others] = windows;
  if (!only || others.length > 0) return undefined;
  return (only.usedPercent ?? 0) >= NEARLY_EXHAUSTED_PERCENT ? latestReset([only]) : undefined;
}

/** Usage was read and no window is exhausted: the provider has capacity again. */
export function usageShowsCapacity(usage: ModelAccountUsage): boolean {
  const windows = usageWindows(usage);
  return !usage.error && windows.length > 0 && !windows.some(windowExhausted);
}

/**
 * The latest reset among the windows. A window without one counts as `missing`,
 * and with no `missing` the answer is undefined.
 */
function latestReset(windows: ModelUsageWindow[], missing?: string): string | undefined {
  let latest: number | undefined;
  for (const window of windows) {
    const stated = Date.parse(window.resetsAt ?? "");
    const resetMs = Number.isNaN(stated) ? Date.parse(missing ?? "") : stated;
    if (Number.isNaN(resetMs)) return undefined;
    latest = Math.max(latest ?? resetMs, resetMs);
  }
  return latest === undefined ? undefined : new Date(latest).toISOString();
}

function ahead(until: string | undefined, now: number): string | undefined {
  return until !== undefined && Date.parse(until) > now ? until : undefined;
}

/**
 * The refusal as the account should keep holding it after `report`: ending
 * when the exhausted window resets, when that comes first, so a usage read that fails later cannot bring the limit back past a
 * reset the provider stated.
 */
export function refusalAfterReport(
  refusal: UsageRefusal | undefined,
  report: ModelAccountReport,
): UsageRefusal | undefined {
  const until = report.usageLimitUntil;
  if (!refusal || !until || Date.parse(until) >= Date.parse(refusal.until)) return refusal;
  return { ...refusal, until };
}

/**
 * The availability read at `now` off the account's status, its usage (null
 * or an error when it could not be read) and the usage refusal it holds. The
 * exhausted windows say when a limit ends better than a refusal's assumed end
 * does: a weekly window outlasts it, a five-hour window may reset before it.
 * The same goes for an account's only window, nearly exhausted, under a refusal
 * that stated no end.
 * A window without a reset time is assumed to end the fallback after the
 * usage was checked, so reading the same usage again never moves the end.
 * Usage that could not be read (null, or an error) proves neither capacity
 * nor a limit, so a limit still ahead carries over from the refusal or from
 * `previous`, the account's last report, whichever ends later. With
 * `unconfirmable`, for an account whose served turn ends a limit, it is marked
 * as unconfirmed: a turn the guardian asks for may run to check it.
 */
export function accountReport(
  status: ModelAccountStatus,
  usage: ModelAccountUsage | null,
  refusal: UsageRefusal | undefined,
  now: number,
  previous?: ModelAccountReport,
  options: { unconfirmable?: true } = {},
): ModelAccountReport {
  const base: ModelAccountReport = { state: "available", account: status };
  if (usage) base.usage = usage;
  if (status.needsReauth) return { ...base, state: "expired" };
  if (!status.loggedIn) return { ...base, state: "unauthorized" };
  if (status.usageLimited === false) return base;

  const limit = (until: string): ModelAccountReport => ({
    ...base,
    state: "usage_limit_reached",
    usageLimitUntil: until,
  });
  if (!usage || usage.error) {
    // The later of the refusal's end and the end last reported: a weekly
    // window read earlier outlasts a refusal's assumed end.
    const carried = [ahead(refusal?.until, now), ahead(previous?.usageLimitUntil, now)]
      .filter((until): until is string => until !== undefined)
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    if (!carried) return base;
    return options.unconfirmable
      ? { ...limit(carried), usageLimitUnconfirmed: true }
      : limit(carried);
  }
  const windows = usageWindows(usage);
  const exhausted = windows.filter(windowExhausted);
  if (exhausted.length > 0) {
    const checkedAt = Date.parse(usage.checkedAt);
    const seenAt = Number.isNaN(checkedAt) ? now : checkedAt;
    const fallback = new Date(seenAt + USAGE_LIMIT_FALLBACK_MS).toISOString();
    const windowEnd = ahead(latestReset(exhausted, fallback), now);
    if (windowEnd) return limit(windowEnd);
  }
  const refusedUntil = ahead(refusal?.until, now);
  if (!refusedUntil) return base;
  const windowReset = refusal?.assumed ? ahead(refusingWindowReset(windows), now) : undefined;
  return limit(windowReset ?? refusedUntil);
}
