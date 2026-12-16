import { fromWallClock, wallClock } from "../personal-data/domain/zoned-time.js";
import type { BriefContext, BriefSlot } from "./brief.js";

export function localBriefContext(
  owner: string,
  slot: BriefSlot,
  timeZone: string,
  now: number,
  intendedDate?: string,
  morningTime = "09:00",
): BriefContext & { timeZone: string } {
  const clock = wallClock(now, timeZone);
  const localDate =
    intendedDate ??
    `${clock.year}-${String(clock.month).padStart(2, "0")}-${String(clock.day).padStart(2, "0")}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) throw new Error("Brief date must be YYYY-MM-DD");
  const [year, month, day] = localDate.split("-").map(Number) as [number, number, number];
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.toISOString().slice(0, 10) !== localDate) throw new Error("Invalid brief date");
  return {
    owner,
    slot,
    localDate,
    timeZone,
    now,
    daylightStart: fromWallClock(
      timeZone,
      year,
      month,
      day,
      ...(morningTime.split(":").map(Number) as [number, number]),
    ),
    daylightEnd: fromWallClock(timeZone, year, month, day + 1),
  };
}
