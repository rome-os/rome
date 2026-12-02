/** One event as `list` prints it. */
export function eventLine(event) {
  const place = event.place ? ` @ ${event.place}` : "";
  return `#${event.id} ${event.date} ${event.start}-${event.end} ${event.title}${place}`;
}

/** One overlapping pair as `conflicts` prints it. */
export function conflictLine([a, b]) {
  return `${a.date}: #${a.id} ${a.start}-${a.end} overlaps #${b.id} ${b.start}-${b.end}`;
}
