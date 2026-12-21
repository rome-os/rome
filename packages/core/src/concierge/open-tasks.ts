// A Concierge chat's open tasks as a renewed session's first turn reads them,
// from the task list Rome keeps rather than from the model
// (docs/concepts/sessions.md#handoff).

import type { ConciergeService } from "./service.js";

/** At most this many open tasks are listed, the newest. */
export const OPEN_TASKS_LISTED = 30;

/**
 * Chat `chatId`'s tasks that have not ended, one line each with its task
 * chat's id, name, status and when a check is due, or null when it has none
 * or is no Concierge chat. The status is the one Rome derives, as `chat_list`
 * reads it. Past {@link OPEN_TASKS_LISTED}, the older ones are only counted.
 */
export async function conciergeOpenTasks(
  service: Pick<ConciergeService, "conciergeChat" | "ownerOfChat" | "deps">,
  chatId: string,
): Promise<string | null> {
  if (!(await service.conciergeChat(chatId))) return null;
  const owner = await service.ownerOfChat(chatId);
  if (!owner) return null;
  const { tasks } = service.deps;
  const rows = (await tasks.repo.listForAgent(true)).filter(
    (task) => task.owner === owner && task.conciergeChat.id === chatId,
  );
  if (rows.length === 0) return null;
  const status = await tasks.statusOf(rows.map((task) => task.row));
  const open = rows.flatMap((task) => {
    const of = status.get(task.row.id);
    return of && of.status !== "ended" ? [{ ...task, status: of }] : [];
  });
  if (open.length === 0) return null;
  // Oldest first, a same-second tie by id: chat ids grow with time.
  open.sort(
    (a, b) =>
      a.row.createdAt.getTime() - b.row.createdAt.getTime() || a.row.id.localeCompare(b.row.id),
  );
  const older = Math.max(0, open.length - OPEN_TASKS_LISTED);
  const lines = open
    .slice(older)
    .map(({ row, status: of }) =>
      [
        `- ${row.id} · ${row.title} · ${of.status}`,
        of.status === "later" && of.laterAt !== null && Number.isFinite(of.laterAt)
          ? ` · check due ${new Date(of.laterAt).toISOString()}`
          : "",
      ].join(""),
    );
  if (older > 0) lines.push(`${older} older open tasks are not listed; chat_list shows them.`);
  return lines.join("\n");
}
