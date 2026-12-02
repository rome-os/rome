const DATE = /^\d{4}-\d{2}-\d{2}$/;

function inRange(date, from, to) {
  if (from && !DATE.test(from)) throw new Error(`Not a date: ${from}`);
  if (to && !DATE.test(to)) throw new Error(`Not a date: ${to}`);
  return (!from || date >= from) && (!to || date <= to);
}

const byTime = (a, b) =>
  a.date.localeCompare(b.date) || a.start.localeCompare(b.start) || a.id - b.id;

/** The events between `from` and `to`, both inclusive and both optional, sorted. */
export function between(events, from, to) {
  return events.filter((e) => inRange(e.date, from, to)).sort(byTime);
}

/** Pairs of events on the same day whose times overlap, in order. */
export function overlaps(events) {
  const sorted = [...events].sort(byTime);
  const pairs = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      if (a.date !== b.date) break;
      if (b.start < a.end) pairs.push([a, b]);
    }
  }
  return pairs;
}
