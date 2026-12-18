// A final GitHub delivery may have been claimed by a Connector worker that
// never answered. After routines start, finish the IDs outstanding at that
// instant. A later webhook still belongs to its own receiver (#3552, W6/W7).
import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../../db/index.js";
import type { EventService } from "../../events/event-service.js";
import { EventsError } from "../../events/events.js";
import { createLogger } from "../../logger.js";

const log = createLogger("github-pending");
// Connector stores seconds and gives up after five failures or one day.
const owed = sql`provider='github' AND published_at IS NULL AND publish_attempts<5`;
type Pending = { id: string; due?: number };

type Publisher = Pick<EventService, "keep" | "observe">;

export function watchGithubRecovery(
  db: DrizzleDb,
  service: Publisher,
  enabled: () => boolean,
  subscribe: (refresh: () => void) => () => void,
) {
  let stop: (() => void) | undefined;
  let disposed = false;
  function refresh() {
    if (disposed) return;
    if (enabled()) {
      // A catalog refresh can leave the same installation enabled.
      stop ??= resumeGithubEvents(db, service, enabled);
    } else {
      stop?.();
      stop = undefined;
    }
  }
  const unsubscribe = subscribe(refresh);
  refresh();
  return () => {
    disposed = true;
    unsubscribe();
    stop?.();
  };
}

export function resumeGithubEvents(
  db: DrizzleDb,
  service: Publisher,
  enabled: () => boolean,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  const stop = () => clearTimeout(timer);
  let failures = 0;
  let batch: Pending[] | undefined;
  let index = 0;
  let later: Pending[] = [];
  function run() {
    try {
      if (enabled()) step();
      failures = 0;
    } catch (error) {
      // A locked database leaves the transaction and this ID untouched.
      failures++;
      log.error("GitHub recovery interrupted", { failures, error: String(error) });
      if (failures < 5) timer = setTimeout(run, 1000 * 4 ** (failures - 1)).unref();
    }
  }
  function step() {
    if (!batch) {
      if (
        !db.get(
          sql`SELECT 1 FROM pragma_table_info('connector__emitted_events') WHERE name='published_at'`,
        )
      )
        return;
      batch = db.all<Pending>(
        sql`SELECT event_id AS id
            FROM connector__emitted_events
            WHERE ${owed} ORDER BY received_at, rowid`,
      );
      if (batch.length) timer = setTimeout(run, 0).unref();
      return;
    }
    const now = Math.floor(Date.now() / 1000);
    const end = Math.min(index + 32, batch.length);
    for (; index < end; index++) {
      const { id, due } = batch[index];
      if (due && due > now) {
        later.push(batch[index]);
        continue;
      }
      const next = deliver(db, service, id, now);
      failures = 0;
      if (next) later.push({ id, due: next });
    }
    if (index < batch.length) {
      timer = setTimeout(run, 0).unref();
    } else if (later.length) {
      batch = later;
      later = [];
      index = 0;
      const first = batch.reduce((at, r) => Math.min(at, r.due ?? now), Infinity);
      timer = setTimeout(run, Math.max(0, first * 1000 - Date.now())).unref();
    } else {
      batch = [];
      timer = undefined;
    }
  }
  run();
  return stop;
}

function deliver(db: DrizzleDb, service: Publisher, id: string, now: number) {
  const result = db.transaction((tx) => {
    // An ordinary drain may already have claimed or finished this ID.
    const row = tx.get<{
      topic: string;
      payload_json: string;
      next_attempt_at: number | null;
      received_at: number;
      publish_attempts: number;
    }>(
      sql`SELECT topic, payload_json, next_attempt_at, received_at, publish_attempts
          FROM connector__emitted_events WHERE event_id=${id} AND ${owed}`,
    );
    if (!row) return;
    if (row.next_attempt_at && row.next_attempt_at > now) {
      // A worker can replace its 15-minute lease with a shorter retry.
      // Recheck at the earliest retry, always respecting the stored deadline.
      const earliest = now + 60 * 4 ** row.publish_attempts;
      return Math.min(row.next_attempt_at, earliest);
    }
    const expired = Date.now() - row.received_at * 1000 > 86_400_000;
    let kept;
    try {
      if (expired) throw new EventsError("invalid_event", "expired");
      if (!row.topic.startsWith("provider:event:github."))
        throw new EventsError("invalid_name", "wrong GitHub topic");
      const event = {
        name: row.topic,
        id,
        source: "connector",
        payload: JSON.parse(row.payload_json),
      };
      if (service.keep(event) === "kept") kept = event;
    } catch (error) {
      // Storage interruptions roll back the transaction without spending an attempt.
      if (!(error instanceof SyntaxError || error instanceof EventsError)) throw error;
      const failures = expired ? 5 : row.publish_attempts + 1;
      const retry = failures < 5 ? now + 60 * 4 ** (failures - 1) : null;
      tx.run(
        sql`UPDATE connector__emitted_events SET publish_attempts=${failures},next_attempt_at=${retry} WHERE event_id=${id}`,
      );
      log.warn("GitHub event not published", {
        id,
        failures,
        retry,
        error: error instanceof SyntaxError ? "invalid_json" : error.code,
      });
      return retry;
    }
    tx.run(
      sql`UPDATE connector__emitted_events SET published_at=${now},next_attempt_at=NULL WHERE event_id=${id}`,
    );
    return kept;
  });
  if (result && typeof result === "object") {
    service.observe(result);
    return;
  }
  return result;
}
