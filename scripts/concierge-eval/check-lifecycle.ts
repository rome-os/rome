import { type Api, type ChatMessage, partsOf } from "./api.js";
import { asks } from "./compare-relay.js";
import { sleep } from "./stack.js";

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
      if (status === "error" || status === "cancelled") return "check run " + status;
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
  return "wake did not settle";
}

/** Only the scenario's new topic chat. Cancelling a schedule's next run would leave the rest. */
export async function clearChecks(
  api: Pick<Api, "tasks" | "checks" | "stopTask" | "cancelCheck">,
  chatId: string,
) {
  const left = await api.checks(chatId);
  const tasks = await api.tasks(chatId);
  const scheduled = tasks.filter(
    (task) => task.status === "later" || left.some((c) => c.taskId === task.id),
  );
  for (const task of scheduled) await api.stopTask(chatId, task.id);
  const remaining = scheduled.length ? await api.checks(chatId) : left;
  for (const check of remaining) if (!check.recurring) await api.cancelCheck(chatId, check.id);
  if (remaining.length && (await api.checks(chatId)).length)
    throw new Error("checks still pending in " + chatId);
  return { left, tasks };
}
