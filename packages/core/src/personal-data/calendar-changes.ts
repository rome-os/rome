// Tells Following what changed on the guardian's calendar, by comparing each
// snapshot a phone sends with the one it replaces. Contract:
// docs/personal-data.md#calendar-changes.

import { createHash } from "node:crypto";
import type { Following, FollowItem } from "../concierge/following.js";
import { createLogger } from "../logger.js";
import { checkUpsert, type IngestEnvelope, snapshotWindow } from "./domain/ingest.js";
import { typeSpec, type SourceSpec } from "./domain/source.js";
import type { PersonalDataRepository, SnapshotRow } from "./repository.js";
import { APPLE_CALENDAR } from "./sources/apple-calendar.js";

const log = createLogger("calendar-changes");

const TYPE = "events";
/** One sync that changes more events than this is told as one item: a calendar was likely turned on or off. */
const MAX_ITEMS = 5;
/** The occurrences or events one item spells out; it counts the rest. */
const MAX_LINES = 3;
const MAX_PEOPLE = 5;

/** An event as it was, as it is, or both. */
interface Change {
  before?: SnapshotRow;
  after?: SnapshotRow;
}

type Span = Pick<SnapshotRow, "startAt" | "endAt">;

export interface CalendarChangesDeps {
  personalData: Pick<PersonalDataRepository, "beforeSnapshot" | "newestOrigin">;
  following: Pick<Following, "register" | "send">;
  /** The ids of the events Rome itself changed on a phone since `since`, epoch milliseconds. */
  changedByRome(since: number): Promise<ReadonlySet<string>>;
}

/**
 * Compares a batch with what is stored and sends what changed. Call it before
 * the batch is stored. It throws only when Following could not keep the
 * changes: do not store the batch then, so that the device sends it again. The
 * changes keep their ids until the snapshot commits, so none is told twice.
 */
export async function sendCalendarChanges(
  deps: CalendarChangesDeps,
  source: SourceSpec,
  envelope: IngestEnvelope,
  receivedAt: number,
): Promise<void> {
  if (source.source !== APPLE_CALENDAR.source) return;
  let items: FollowItem[];
  try {
    items = await itemsOf(deps, source, envelope, receivedAt);
  } catch (error) {
    // The calendar still syncs when its changes cannot be read.
    log.error("calendar changes not read", { error });
    return;
  }
  await registerCalendar(deps.following);
  if (items.length === 0) return;
  const received = await deps.following.send(source.source, items);
  log.info("calendar changes sent", { items: items.length, received });
}

/** Names the calendar as a source. Call it at boot once a phone has synced one. */
export function registerCalendar(following: Pick<Following, "register">): Promise<void> {
  return following.register(APPLE_CALENDAR.source, APPLE_CALENDAR.title, {
    now: true,
    digest: false,
  });
}

/**
 * The ids of the calendar events that runs of an operation on a device
 * changed, by the runs' arguments. An event Rome adds is not among them: it has
 * no attendees, so it is never told.
 */
export function eventIdsChangedBy(runs: readonly unknown[]): Set<string> {
  const ids = runs.map((run) => {
    const { operation, arguments: given, args } = (run ?? {}) as Record<string, unknown>;
    const id = ((given ?? args ?? {}) as Record<string, unknown>).id;
    return operation === "calendar.update_event" || operation === "calendar.delete_event"
      ? id
      : undefined;
  });
  return new Set(ids.filter((id) => typeof id === "string"));
}

async function itemsOf(
  deps: CalendarChangesDeps,
  source: SourceSpec,
  envelope: IngestEnvelope,
  receivedAt: number,
): Promise<FollowItem[]> {
  const spec = typeSpec(source, TYPE);
  const { snapshot } = envelope;
  if (!spec || !snapshot) return [];
  const origin = envelope.origin.id;
  // Two phones hold the same events under different ids, so only one is told from.
  if (deps.personalData.newestOrigin(source.source, receivedAt, origin) !== origin) return [];
  const last = deps.personalData.beforeSnapshot(
    source.source,
    origin,
    TYPE,
    { id: snapshot.id, readAt: Date.parse(snapshot.readAt) },
    receivedAt,
  );
  if (!last) return [];

  const sent = new Map<string, SnapshotRow>();
  let refused = false;
  for (const raw of envelope.upserts) {
    const checked = checkUpsert(source, raw, receivedAt);
    if (!checked.ok) refused = true;
    else sent.set(checked.item.key, { ...checked.item, snapshotId: snapshot.id });
  }
  const window = snapshot.windows?.find((w) => w.type === TYPE);
  // A batch with a refused event does not commit, so nothing is gone yet.
  const commits =
    window && !refused ? snapshotWindow(spec, snapshot, window, receivedAt) : undefined;

  const stored = new Map(last.rows.map((row) => [row.key, row]));
  const changes: Change[] = [];
  const added: SnapshotRow[] = [];
  for (const after of sent.values()) {
    const before = stored.get(after.key);
    if (before) changes.push({ before, after });
    // One outside the last window was on the calendar all along, for all Rome knows.
    // By its middle, since a phone in another time zone moves the edge by hours.
    else if (inside(middleOf(after), last.window)) added.push(after);
  }
  const gone = commits
    ? last.rows.filter(
        (row) => !sent.has(row.key) && row.snapshotId !== snapshot.id && inside(row, commits),
      )
    : [];
  changes.push(...pairMoved(gone, added));

  const byRome = await deps.changedByRome(last.window.readAt);
  const worth = changes.filter(
    (change) =>
      differs(change) &&
      shown(change).endAt > receivedAt &&
      [change.before, change.after].some((row) => row && peopleOf(row).length > 0) &&
      !byRome.has(eventIdOf(change.before ?? shown(change))),
  );
  const groups = [
    ...groupBy(worth, (change) => eventIdOf(change.before ?? shown(change))).values(),
  ];
  const name = (parts: Change[]) => itemId(last.window.id, parts);
  if (groups.length > MAX_ITEMS) return [bulkItem(name(worth), groups)];
  return groups.map((group) => itemOf(name(group), group));
}

function groupBy<T>(items: readonly T[], nameOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(nameOf(item), [...(groups.get(nameOf(item)) ?? []), item]);
  return groups;
}

/** Whether the span lies inside the window, not only against its edge. */
const inside = (span: Span, window: Span) =>
  span.startAt < window.endAt && span.endAt > window.startAt;

const middleOf = ({ startAt, endAt }: Span): Span => {
  const middle = (startAt + endAt) / 2;
  return { startAt: middle, endAt: middle };
};

const shown = (change: Change) => (change.after ?? change.before) as SnapshotRow;

const textOf = (row: SnapshotRow, field: string) => {
  const value = row.metadata?.[field];
  return typeof value === "string" ? value : "";
};
const eventIdOf = (row: SnapshotRow) => textOf(row, "id") || row.key;
const canceled = (row: SnapshotRow | undefined) => !!row && textOf(row, "status") === "canceled";
// Sorted: the phone lists the same people in another order at each sync.
const peopleOf = (row: SnapshotRow): string[] => {
  const people = row.metadata?.attendees;
  return Array.isArray(people) ? people.filter((p) => typeof p === "string").sort() : [];
};

/**
 * A repeating event that moves gets new keys, since a key holds the
 * occurrence's original start, and editing it from one occurrence on gives it a
 * new id too. So an event gone and one added in the same sync are one that
 * moved when they share the id, or else the title and calendar. The closest
 * starts pair first: by order alone, one occurrence that moved across the
 * window's edge would give every later one the date of another.
 */
function pairMoved(gone: SnapshotRow[], added: SnapshotRow[]): Change[] {
  const before = new Set(gone);
  const after = new Set(added);
  const pairs: Change[] = [];
  const sameName = (row: SnapshotRow) =>
    JSON.stringify([textOf(row, "title"), textOf(row, "calendar")]);
  for (const nameOf of [eventIdOf, sameName]) {
    const named = groupBy([...after], nameOf);
    const near = [...before]
      .flatMap((was) => (named.get(nameOf(was)) ?? []).map((is) => ({ was, is })))
      .sort((a, b) => apart(a) - apart(b));
    for (const { was, is } of near) {
      if (!before.has(was) || !after.has(is)) continue;
      before.delete(was);
      after.delete(is);
      pairs.push({ before: was, after: is });
    }
  }
  return [
    ...pairs,
    ...[...before].map((row) => ({ before: row })),
    ...[...after].map((row) => ({ after: row })),
  ];
}

const apart = ({ was, is }: { was: SnapshotRow; is: SnapshotRow }) =>
  Math.abs(was.startAt - is.startAt);

const FIELDS = ["when", "title", "location", "status"] as const;
type Facts = Record<(typeof FIELDS)[number], string>;

/**
 * What of an event counts as a change. The rest, such as the notes and the
 * order of the attendees, changes with no one having touched the event.
 */
function factsOf(row: SnapshotRow): Facts {
  const status = textOf(row, "status");
  return {
    // A timed event is its instants and an all-day one its dates, so neither
    // changes when the phone is in another time zone.
    when: isAllDay(row) ? whenOf(row) : `${row.startAt}-${row.endAt}`,
    title: textOf(row, "title"),
    location: textOf(row, "location"),
    status: status === "none" || !status ? "confirmed" : status,
  };
}

function changedFields(before: SnapshotRow, after: SnapshotRow) {
  const [was, is] = [factsOf(before), factsOf(after)];
  return FIELDS.filter((field) => was[field] !== is[field]);
}

function differs({ before, after }: Change): boolean {
  if (!before) return !canceled(after);
  if (!after) return !canceled(before);
  return changedFields(before, after).length > 0;
}

const isAllDay = (row: SnapshotRow) => row.metadata?.allDay === true;

function whenOf(row: SnapshotRow): string {
  const allDay = isAllDay(row);
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: row.tz,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    ...(allDay ? {} : { hour: "numeric", minute: "2-digit", timeZoneName: "short" }),
  });
  return format.formatRange(row.startAt, row.endAt) + (allDay ? ", all day" : "");
}

function lineOf(change: Change): string {
  const { before, after } = change;
  if (!before || !after) return whenOf(shown(change));
  const fields = changedFields(before, after);
  const [was, is] = [before, after].map((row) => ({ ...factsOf(row), when: whenOf(row) }));
  return [
    ...(fields.includes("when") ? [] : [is.when]),
    ...fields.map((field) => `${field} was ${was[field] || "empty"}, now ${is[field] || "empty"}`),
  ].join("; ");
}

function kindOf(group: Change[]): string {
  if (group.every((change) => !change.before)) return "New calendar event";
  if (group.every((change) => !change.after)) return "Event no longer on the calendar";
  if (group.every((change) => canceled(change.after))) return "Calendar event canceled";
  return "Calendar event changed";
}

const more = (total: number, shownCount: number, what: string) =>
  total > shownCount ? [`and ${total - shownCount} more ${what}`] : [];

function itemOf(id: string, group: Change[]): FollowItem {
  const sorted = [...group].sort((a, b) => shown(a).startAt - shown(b).startAt);
  const first = shown(sorted[0]);
  const people = peopleOf(first);
  const kind = kindOf(group);
  const location = textOf(first, "location");
  return {
    id,
    kind,
    title: textOf(first, "title") || "Untitled event",
    summary: [
      ...sorted.slice(0, MAX_LINES).map(lineOf),
      ...more(sorted.length, MAX_LINES, "occurrences"),
      ...(first.metadata?.recurring === true ? ["Repeating event"] : []),
      ...(location ? [`Location: ${location}`] : []),
      `With: ${[...people.slice(0, MAX_PEOPLE), ...more(people.length, MAX_PEOPLE, "people")].join(", ")}`,
      ...(kind === "Event no longer on the calendar"
        ? ["It was deleted, or moved to a date more than 15 days ahead"]
        : []),
    ].join("\n"),
    addressedTo: "direct",
  };
}

function bulkItem(id: string, groups: Change[][]): FollowItem {
  return {
    id,
    kind: "Many calendar events changed at once",
    title: `${groups.length} events changed in one sync`,
    summary: [
      "A calendar or an account may have been turned on or off on the phone",
      ...groups
        .slice(0, MAX_ITEMS)
        .map(
          (group) => `${kindOf(group)}: ${textOf(shown(group[0]), "title")}, ${lineOf(group[0])}`,
        ),
      ...more(groups.length, MAX_ITEMS, "events"),
    ].join("\n"),
    addressedTo: "direct",
  };
}

/**
 * The same for a batch sent again, since the last committed snapshot is still
 * the same, and another once a later sync makes the same change again.
 */
function itemId(lastSnapshot: string, changes: Change[]): string {
  const parts = changes.map(({ before, after }) => [
    before?.key ?? null,
    after ? [after.key, factsOf(after)] : null,
  ]);
  const hash = createHash("sha256")
    .update(JSON.stringify([lastSnapshot, parts.map((part) => JSON.stringify(part)).sort()]))
    .digest("hex")
    .slice(0, 32);
  return `${APPLE_CALENDAR.source}:change:${hash}`;
}
