import { type Api, type ChatMessage, partsOf } from "./api.js";
import { asks } from "./compare-relay.js";
import { sleep } from "./stack.js";

export function assertCheckBatch(
  scenarios: readonly { row: string; wake?: unknown }[],
  concurrency: number,
  runs = 1,
) {
  if (!scenarios.some((s) => s.row === "checks")) return;
  if (scenarios.some((s) => s.row !== "checks"))
    throw new Error("Run checks separately from other scenarios");
  if (runs !== 1 && scenarios.some((s) => s.wake))
    throw new Error("Use --runs 1 and review wake traces before restoring the stack");
  if (concurrency !== 1) throw new Error("checks share one data store; run with --concurrency 1");
}

export function unexpectedCard(message: ChatMessage) {
  return asks(message) || partsOf(message).some((p) => p.type === "connect_card");
}

/** The chat can look idle while the wake is still queued, or finish before the first poll. */
export async function waitForWake(
  api: Pick<Api, "checkRunStatus" | "turns">,
  chatId: string,
  checkId: string,
  now = Date.now,
  pause = sleep,
): Promise<string | null> {
  const until = now() + 15 * 60_000;
  let finished = false;
  let quietSince: number | null = null;
  while (now() < until) {
    if (!finished) {
      const status = await api.checkRunStatus(checkId);
      // An error can schedule a retry that the run history does not show.
      if (status === "error") throw new Error("Check may retry: " + checkId);
      if (status === "cancelled") return "check run cancelled";
      finished = status === "success";
    }
    if (finished) {
      if ((await api.turns(chatId)).length) quietSince = null;
      else {
        quietSince ??= now();
        if (now() - quietSince >= 20_000 && now() < until) return null;
      }
    }
    await pause(1000);
  }
  throw new Error(
    "Wake did not settle in " +
      chatId +
      " for check " +
      checkId +
      "; reset the disposable stack before continuing",
  );
}

/** The driver must halt, but delegating was an observed model failure. */
export class UnexpectedTask extends Error {
  constructor(
    readonly chatId: string,
    reason: string,
  ) {
    super("Unexpected task in " + chatId + ": " + reason);
  }
}

/** Only the scenario's new topic chat. Cancelling a schedule's next run would leave the rest. */
export async function clearChecks(
  api: Pick<Api, "tasks" | "checks" | "stopTask" | "cancelCheck" | "turns" | "chatRoutines">,
  chatId: string,
) {
  const left = await api.checks(chatId);
  const tasks = await api.tasks(chatId);
  const toStop = tasks.filter(
    (task) => task.status !== "ended" || left.some((c) => c.taskId === task.id),
  );
  const delegated = toStop.length > 0 || left.some((c) => c.taskId !== null);
  try {
    for (const task of toStop) await api.stopTask(chatId, task.id);
    const remaining = toStop.length ? await api.checks(chatId) : left;
    for (const check of remaining) if (!check.recurring) await api.cancelCheck(chatId, check.id);
    if ((await api.checks(chatId)).length) throw new Error("checks still pending in " + chatId);
    if (
      (await api.tasks(chatId)).some((task) => task.status !== "ended") ||
      (await api.turns(chatId)).length
    )
      throw new Error("work still active in " + chatId);
    // A check can fire before the first poll and never appear in the pending list.
    for (const row of await api.chatRoutines(chatId)) {
      // A paused check never fired. The refusal still fails because the row exists.
      if (row.enabled === false && row.lastRun === null && row.lastFiredAt === null) continue;
      const status = row.lastRun?.status;
      if (status !== "success" && status !== "cancelled")
        throw new Error("Unconfirmed check: " + row.id);
    }
  } catch (error) {
    if (delegated) throw new UnexpectedTask(chatId, String(error));
    throw error;
  }
  // A stop can queue a report after the chat already looks idle.
  if (delegated) throw new UnexpectedTask(chatId, "Task report may still arrive");
  return { left, tasks };
}
