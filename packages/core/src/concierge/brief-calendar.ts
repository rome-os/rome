import type { PersonalDataRepository } from "../personal-data/repository.js";
import { queryPersonalData } from "../personal-data/read.js";
import { APPLE_CALENDAR } from "../personal-data/sources/apple-calendar.js";
import { fromWallClock, wallClock } from "../personal-data/domain/zoned-time.js";
import { briefFingerprint, type BriefCandidate, type BriefContext } from "./brief.js";

/** A feature-local read of the phone's calendar store. It does not wake a phone or poll a service. */
export function collectBriefCalendar(
  repo: PersonalDataRepository,
  context: BriefContext & { timeZone: string },
): BriefCandidate[] {
  if (context.owner !== "guardian") return [];
  const clock = wallClock(context.now, context.timeZone);
  const start = fromWallClock(context.timeZone, clock.year, clock.month, clock.day);
  const end = fromWallClock(context.timeZone, clock.year, clock.month, clock.day + 1);
  const answer = queryPersonalData(
    repo,
    APPLE_CALENDAR,
    {
      source: "apple_calendar",
      types: ["events"],
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      timeZone: context.timeZone,
      records: { limit: 100 },
    },
    { tz: context.timeZone, now: context.now },
  );
  if ("error" in answer) return [];
  const sync = answer.freshness.events?.syncedThrough;
  if (
    !sync ||
    !Number.isFinite(Date.parse(sync)) ||
    context.now - Date.parse(sync) > 24 * 60 * 60_000
  )
    return [];
  const candidates: BriefCandidate[] = [];
  for (const result of answer.results) {
    if (!("records" in result)) continue;
    for (const raw of result.records) {
      const record = raw as Record<string, unknown>;
      if (String(record.status ?? "").startsWith("cancel")) continue;
      if (
        typeof record.endISO !== "string" ||
        !Number.isFinite(Date.parse(record.endISO)) ||
        Date.parse(record.endISO) <= context.now
      )
        continue;
      if (typeof (record.id ?? record.key) !== "string") continue;
      const title =
        typeof record.title === "string" ? record.title.slice(0, 200) : "Calendar event";
      const facts = JSON.stringify({
        title,
        start: record.startISO,
        end: record.endISO,
        location: record.location,
        notes: record.notes,
        allDay: record.allDay,
        syncedThrough: sync,
      });
      candidates.push({
        id: `event:${JSON.stringify([record.id ?? record.key, record.occurrence])}`,
        owner: context.owner,
        source: "calendar",
        title,
        facts: facts.slice(0, 1200),
        fingerprint: briefFingerprint({
          title,
          start: record.startISO,
          end: record.endISO,
          location: record.location,
          notes: record.notes,
          allDay: record.allDay,
        }),
        firstObservedAt: context.now,
        allowed: true,
      });
    }
  }
  return candidates;
}
