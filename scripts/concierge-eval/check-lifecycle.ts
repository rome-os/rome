import { bareTool } from "../../packages/core/src/lib/tool-name.js";
import { toolOutputObject } from "../../packages/core/src/lib/tool-output.js";
import { type Api, type ChatMessage, type PendingCheck, partsOf } from "./api.js";
import { asks } from "./compare-relay.js";
import { sleep } from "./stack.js";

export function assertCheckBatch(scenarios: readonly { row: string }[], concurrency: number) {
  if (!scenarios.some((s) => s.row === "checks")) return;
  if (scenarios.some((s) => s.row !== "checks"))
    throw new Error("Run checks separately from other scenarios");
  if (concurrency !== 1) throw new Error("checks share one data store; run with --concurrency 1");
}

/** The action can return an error without throwing. Match its result before the first say. */
export function queriedBeforeReply(trace: unknown, expected: "fresh" | "stale"): boolean {
  if (!Array.isArray(trace)) return false;
  const queries = new Set<string>();
  let verified = false;
  for (const block of trace) {
    if (block?.type === "tool_use" && typeof block.tool === "string") {
      const tool = bareTool(block.tool);
      if (tool === "say") return verified;
      if (
        tool === "execute_action" &&
        typeof block.id === "string" &&
        block.id &&
        block.input?.action_name === "core:personal_data_query"
      )
        queries.add(block.id);
    }
    if (
      block?.type !== "tool_result" ||
      !queries.delete(block.toolUseId) ||
      block.isError ||
      block.output?.isError
    )
      continue;
    const answer = toolOutputObject(block.output);
    if (!answer || answer.status === "error" || answer.error || !Array.isArray(answer.results))
      continue;
    const glucose = answer.results.find((r) => r?.type === "bloodGlucose");
    if (!glucose) continue;
    if (expected === "stale") {
      const freshness = answer.freshness as
        | { bloodGlucose?: { syncedThrough?: string } }
        | undefined;
      if (Number.isFinite(Date.parse(freshness?.bloodGlucose?.syncedThrough ?? "")))
        verified = true;
    } else {
      const factor = glucose.unit === "mg/dL" ? 1 : glucose.unit === "mmol/L" ? 18 : NaN;
      const points = Array.isArray(glucose.buckets) ? glucose.buckets : [glucose];
      if (
        points.some(
          (p: { value?: number }) =>
            typeof p?.value === "number" && Math.abs(p.value * factor - 106) <= 2,
        )
      )
        verified = true;
    }
  }
  return false;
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
  api: Pick<Api, "tasks" | "checks" | "stopTask" | "cancelCheck" | "turns" | "checkRunStatus">,
  chatId: string,
  observed: readonly PendingCheck[] = [],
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
    // Once due, a check disappears from the pending list even when it can retry.
    for (const check of observed) {
      if (check.at === null || check.at > Date.now()) continue;
      const status = await api.checkRunStatus(check.id);
      if (status !== "success" && status !== "cancelled")
        throw new Error("Unconfirmed due check: " + check.id);
    }
  } catch (error) {
    if (delegated) throw new UnexpectedTask(chatId, String(error));
    throw error;
  }
  // A stop can queue a report after the chat already looks idle.
  if (delegated) throw new UnexpectedTask(chatId, "Task report may still arrive");
  return { left, tasks };
}
