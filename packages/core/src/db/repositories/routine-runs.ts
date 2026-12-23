import { and, desc, eq, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { routineRuns, routines } from "../schema.js";
import type { DrizzleDb } from "../index.js";
import type { RoutineRun, RoutineRunStatus } from "../../routines/types.js";

type RoutineRunRow = typeof routineRuns.$inferSelect;

/** The most recent run of a routine, as surfaced to the list view's status
 * badge ("Running" / "Failed" / last-run-at). */
export interface RoutineLatestRun {
  status: RoutineRunStatus;
  firedAt: Date;
}

export function toRoutineRun(row: RoutineRunRow): RoutineRun {
  return {
    id: row.id,
    routineId: row.routineId,
    executionId: row.executionId,
    status: row.status as RoutineRunStatus,
    payload: (row.payload ?? undefined) as Record<string, unknown> | undefined,
    firedAt: row.firedAt,
    durationMs: row.durationMs ?? undefined,
    error: row.error ?? undefined,
  };
}

export class RoutineRunsRepository {
  constructor(private db: DrizzleDb) {}

  async create(data: {
    routineId: string;
    executionId: string;
    status: RoutineRunStatus;
    payload?: Record<string, unknown>;
    firedBy?: string;
  }): Promise<string> {
    const id = uuid();
    const now = new Date();
    await this.db.insert(routineRuns).values({
      id,
      routineId: data.routineId,
      executionId: data.executionId,
      status: data.status,
      payload: (data.payload ?? null) as unknown,
      firedBy: data.firedBy ?? null,
      firedAt: now,
      durationMs: null,
      error: null,
    });
    return id;
  }

  async updateStatus(
    id: string,
    data: {
      status: RoutineRunStatus;
      durationMs?: number;
      error?: string;
    },
  ) {
    const values: Record<string, unknown> = { status: data.status };
    if (data.durationMs !== undefined) values.durationMs = data.durationMs;
    if (data.error !== undefined) values.error = data.error;

    await this.db.update(routineRuns).set(values).where(eq(routineRuns.id, id));
  }

  /**
   * Ends every `running` run as `error` with `error`, and returns how many it
   * ended. Call only at boot, before any routine can fire: every run still
   * `running` then was left by a process that is gone. `pending_approval` runs
   * are kept: they wait on a guardian approval, which outlives a restart.
   */
  async markRunningInterrupted(error: string): Promise<number> {
    const result = await this.db
      .update(routineRuns)
      .set({ status: "error", error })
      .where(eq(routineRuns.status, "running"));
    return Number(result.changes ?? 0);
  }

  /** A single run by id — the trace endpoint uses this to resolve a run's
   * `executionId` (the root of its action-execution tree). */
  async findById(id: string): Promise<RoutineRun | null> {
    const rows = await this.db.select().from(routineRuns).where(eq(routineRuns.id, id)).limit(1);
    return rows[0] ? toRoutineRun(rows[0]) : null;
  }

  /** What fired the run rooted at `executionId`: a trigger type or `run_now`.
   * A run that predates the column reports its routine's current trigger type.
   * Null when no run has that root. */
  async findFiredBy(executionId: string): Promise<string | null> {
    const rows = await this.db
      .select({ firedBy: routineRuns.firedBy, trigger: routines.trigger })
      .from(routineRuns)
      .leftJoin(routines, eq(routines.id, routineRuns.routineId))
      .where(eq(routineRuns.executionId, executionId))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return row.firedBy ?? (row.trigger as { type: string } | null)?.type ?? null;
  }

  async findByRoutineId(
    routineId: string,
    opts: { limit?: number; offset?: number } = {},
  ): Promise<RoutineRun[]> {
    const limit = opts.limit ?? 20;
    const offset = opts.offset ?? 0;

    const rows = await this.db
      .select()
      .from(routineRuns)
      .where(eq(routineRuns.routineId, routineId))
      .orderBy(desc(routineRuns.firedAt))
      .limit(limit)
      .offset(offset);

    return rows.map(toRoutineRun);
  }

  /** Every currently-running run of a routine. The stop path uses this because
   * runs aren't serialized per routine, so more than one can be live at once and
   * an older run can still be running after a newer one finished — looking only
   * at the newest row would miss it. Excludes `pending_approval` deliberately:
   * those have no live process to kill and are the approval flow's to resolve. */
  async findRunningByRoutineId(routineId: string): Promise<RoutineRun[]> {
    const rows = await this.db
      .select()
      .from(routineRuns)
      .where(and(eq(routineRuns.routineId, routineId), eq(routineRuns.status, "running")))
      .orderBy(desc(routineRuns.firedAt));
    return rows.map(toRoutineRun);
  }

  /** Latest run per routine id, batched for the list view's status badges so the
   * cards get Running/Failed/last-run state without an N+1 of per-card queries.
   * The id is a deterministic tiebreak when two runs share a fired_at second.
   * Routines with no runs are simply absent from the map. */
  async findLatestByRoutineIds(ids: string[]): Promise<Map<string, RoutineLatestRun>> {
    if (ids.length === 0) return new Map();

    // One seek per routine in `idx_routine_runs_latest`, which holds every
    // column read here. `fired_at` follows `payload` in the row, so reading it
    // from the table walks the payload too.
    const rows = await this.db.all<{
      routineId: string;
      status: RoutineRunStatus;
      firedAt: number;
    }>(
      sql`
        SELECT run.routine_id AS routineId, run.status AS status, run.fired_at AS firedAt
        FROM json_each(${JSON.stringify(ids)}) wanted
        JOIN routine_runs run ON run.routine_id = wanted.value
          AND (run.fired_at, run.id) = (
            SELECT fired_at, id FROM routine_runs
            WHERE routine_id = wanted.value
            ORDER BY fired_at DESC, id DESC LIMIT 1
          )
      `,
    );
    return new Map(
      rows.map((row) => [
        row.routineId,
        { status: row.status, firedAt: new Date(row.firedAt * 1_000) },
      ]),
    );
  }
}
