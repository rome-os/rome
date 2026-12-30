// The routines as the Routines page lists them, each with its latest run. The
// page reads them through `GET /routines`, and agents through
// `system:read_routines` (routines/agent-tools.ts).

import type { RoutineLatestRun, RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { RoutineEngine } from "./engine.js";

type RoutineRow = Awaited<ReturnType<RoutinesRepository["findAll"]>>[number];

/** Every routine with its latest run, or null for one that never ran, and why nothing can
 * fire it now, if so. */
export async function listRoutinesWithLastRun(deps: {
  routines: Pick<RoutinesRepository, "findAll">;
  routineRuns: Pick<RoutineRunsRepository, "findLatestByRoutineIds">;
  engine: Pick<RoutineEngine, "brokenReason">;
}): Promise<Array<{ row: RoutineRow; lastRun: RoutineLatestRun | null; brokenReason?: string }>> {
  const rows = await deps.routines.findAll();
  const latest = await deps.routineRuns.findLatestByRoutineIds(rows.map((r) => r.id));
  return rows.map((row) => ({
    row,
    lastRun: latest.get(row.id) ?? null,
    brokenReason: deps.engine.brokenReason(row.id),
  }));
}
