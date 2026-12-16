/** Exact daily wall-clock occurrences, including BYSETPOS over the hour/minute grid. */
export function dailyClockTimes(rrule: string, localTime: string): string[] | null {
  const rule: Record<string, string | undefined> = Object.fromEntries(
    rrule
      .toUpperCase()
      .replace(/^RRULE:/, "")
      .split(";")
      .map((field) => field.split("=")),
  );
  if (rule.FREQ !== "DAILY") return null;
  const clock = /^(\d{1,2}):(\d{2})$/.exec(localTime);
  if (!clock) throw new Error("Daily time must be HH:mm");
  const numbers = (field: string | undefined, fallback: number, max: number): number[] => {
    const values =
      field === undefined
        ? [fallback]
        : field.split(",").map((value) => (/^\d+$/.test(value) ? Number(value) : NaN));
    if (
      !values.length ||
      values.some((value) => !Number.isInteger(value) || value < 0 || value > max)
    )
      throw new Error("Invalid daily hour or minute");
    return [...new Set(values)].sort((a, b) => a - b);
  };
  const hours = numbers(rule.BYHOUR, Number(clock[1]), 23);
  const minutes = numbers(rule.BYMINUTE, Number(clock[2]), 59);
  const grid = hours.flatMap((hour) =>
    minutes.map((minute) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`),
  );
  if (!rule.BYSETPOS) return grid;
  const positions = rule.BYSETPOS.split(",").map((value) =>
    /^-?\d+$/.test(value) ? Number(value) : NaN,
  );
  if (positions.some((value) => !Number.isInteger(value) || value === 0))
    throw new Error("Invalid daily BYSETPOS");
  const selected = new Set(
    positions
      .map((value) => grid[value > 0 ? value - 1 : grid.length + value])
      .filter((value): value is string => value !== undefined),
  );
  if (!selected.size) throw new Error("Daily rule selects no occurrence");
  return grid.filter((time) => selected.has(time));
}

/** Encodes exact pairs, not the cross product of different hours and minutes. */
export function dailyRuleForTimes(input: readonly string[]): { localTime: string; rrule: string } {
  const times = [...new Set(input)].sort();
  if (!times.length || times.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)))
    throw new Error("Daily times must be HH:mm");
  const hours = [...new Set(times.map((time) => Number(time.slice(0, 2))))].sort((a, b) => a - b);
  const minutes = [...new Set(times.map((time) => Number(time.slice(3))))].sort((a, b) => a - b);
  const grid = hours.flatMap((hour) =>
    minutes.map((minute) => `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`),
  );
  const fields = ["FREQ=DAILY", `BYHOUR=${hours.join(",")}`];
  if (minutes.length > 1) fields.push(`BYMINUTE=${minutes.join(",")}`);
  if (grid.length !== times.length)
    fields.push(`BYSETPOS=${times.map((time) => grid.indexOf(time) + 1).join(",")}`);
  return { localTime: times[0]!, rrule: fields.join(";") };
}
