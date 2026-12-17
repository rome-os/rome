import {
  TASK_LINKS_MAX_IDS,
  TASK_LIST_CHANGED_EVENT,
  type TaskListChangedEvent,
  type TaskLinksResponse,
  type TaskListResponse,
} from "@rome/api-types/task-list";
import type { Context } from "hono";
import { Hono } from "hono";
import { ChatTaskList } from "../../concierge/task-list.js";
import type { ConciergeService } from "../../concierge/service.js";
import type { LiveEventEmit } from "../../lib/live-event.js";
import type { ApiDeps } from "../deps.js";
import { streamEvents } from "./concierge.js";
import { updateRoutine } from "../../routines/update.js";
import { currentChatOwner } from "../../access/session-actor.js";

type TaskListApiDeps = Pick<
  ApiDeps,
  "concierge" | "routinesRepo" | "routineRunsRepo" | "routineEngine"
>;

const lists = new WeakMap<ConciergeService, ChatTaskList>();

/** The task list reader over `deps`, one per Concierge service. Null without the Concierge. */
export function chatTaskListOf(deps: TaskListApiDeps): ChatTaskList | null {
  const concierge = deps.concierge;
  if (!concierge) return null;
  let list = lists.get(concierge);
  if (!list) {
    list = new ChatTaskList({
      tasks: concierge.deps.tasks,
      checks: concierge.deps.checks,
      following: () => {
        try {
          return concierge.following;
        } catch {
          // Following is attached after boot; until then there is none.
          return null;
        }
      },
      routines: deps.routinesRepo,
      routineRuns: deps.routineRunsRepo,
      routineEngine: deps.routineEngine,
    });
    lists.set(concierge, list);
  }
  return list;
}

/**
 * How to subscribe to chat `chatId`'s task list, or null when it has none.
 * Subscribed, it emits `tasks_changed` whenever the list may have changed.
 */
export async function chatTaskEvents(
  deps: TaskListApiDeps,
  chatId: string,
): Promise<((emit: LiveEventEmit) => () => void) | null> {
  const owner = (await deps.concierge?.ownerOfTaskList(chatId)) ?? null;
  return owner === null ? null : (emit) => subscribeChatTasks(deps, chatId, owner, emit);
}

function subscribeChatTasks(
  deps: TaskListApiDeps,
  chatId: string,
  owner: string,
  emit: LiveEventEmit,
): () => void {
  const list = chatTaskListOf(deps);
  if (!list) return () => {};
  return list.watch(chatId, owner, ({ follows, taskIds, list: listChanged }) =>
    emit(TASK_LIST_CHANGED_EVENT, {
      chatId,
      ...(follows ? { follows: true } : {}),
      taskIds,
      ...(listChanged ? {} : { list: false }),
    } satisfies TaskListChangedEvent),
  );
}

/**
 * A Concierge chat's task list: its task chats and what runs for it on its
 * own, and the actions of its rows: Stop a task chat at work, cancel a
 * reminder, unfollow, pause, resume or delete a routine, and pause or resume
 * the daily briefs. Every route is any member's: an archived chat is not
 * found, and an action reaches only a row the chat's list shows to the
 * person asking, so only the owner reaches their daily briefs.
 * docs/domains/chats.md#task-list
 */
export function chatTaskListRoutes(deps: TaskListApiDeps): Hono {
  const app = new Hono();

  /** The chat's owner and the Concierge, or the response when there is no such chat. */
  const gate = async (
    c: Context,
  ): Promise<
    { concierge: ConciergeService; list: ChatTaskList; chatId: string; owner: string } | Response
  > => {
    const concierge = deps.concierge;
    const list = chatTaskListOf(deps);
    if (!concierge || !list) return c.json({ error: "Concierge is not available" }, 404);
    const chatId = c.req.param("chatId") ?? "";
    // A chat on a connection has its task list too, read on the dashboard.
    const owner = await concierge.ownerOfTaskList(chatId);
    if (owner === null) {
      return c.json({ error: "No such Concierge chat" }, 404);
    }
    return { concierge, list, chatId, owner };
  };

  app.get("/chats/:chatId/tasks", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    // The clients' `?grouping=panel` names the only grouping there is.
    const endedBefore = c.req.query("endedBefore") || undefined;
    const viewer = await currentChatOwner();
    return c.json(
      (await at.list.read(at.chatId, at.owner, { endedBefore, viewer })) satisfies TaskListResponse,
    );
  });

  // The same `tasks_changed` events as the `chat.tasks:<chatId>` topic of the
  // live events socket, for a tab that cannot open the socket.
  app.get("/chats/:chatId/tasks/events", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    return streamEvents(c, (emit) => subscribeChatTasks(deps, at.chatId, at.owner, emit));
  });

  // The task chats among `ids` of this chat's owner, from any of their
  // Concierge chats, as a task link draws them.
  app.get("/chats/:chatId/task-links", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    const ids = [
      ...new Set(
        (c.req.query("ids") ?? "")
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ].slice(0, TASK_LINKS_MAX_IDS);
    const { tasks } = at.concierge.deps;
    const found = (await tasks.repo.getManyWithChat(ids)).filter((task) => task.owner === at.owner);
    const status = await tasks.statusOf(found.map((task) => task.row));
    return c.json({
      tasks: found.flatMap((task) => {
        const of = status.get(task.row.id);
        return of
          ? [{ id: task.chat.id, name: task.chat.name, status: of.status, endReason: of.endReason }]
          : [];
      }),
    } satisfies TaskLinksResponse);
  });

  // Stops one of the chat's tasks at once, as its row's Stop does.
  app.post("/chats/:chatId/tasks/:taskId/stop", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    const taskId = c.req.param("taskId");
    // The chat's list decides, as for Done: the main chat's also holds the
    // tasks started from a chat on a connection.
    const { tasks } = await at.list.parts(at.chatId, at.owner);
    if (!tasks.some((found) => found.task.id === taskId)) {
      return c.json({ error: "No such task in this chat" }, 404);
    }
    await at.concierge.stopTask(taskId, "guardian");
    return c.json({ ok: true });
  });

  // Marks a one-off task of the chat done, as its row's status mark does on
  // hover. A scheduled task and an ended one are not marked.
  app.post("/chats/:chatId/tasks/:taskId/done", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    const taskId = c.req.param("taskId");
    const { tasks } = await at.list.parts(at.chatId, at.owner);
    const item = tasks.find((found) => found.task.id === taskId);
    if (!item) return c.json({ error: "No such task in this chat" }, 404);
    if (item.schedule !== null || item.task.status === "ended") {
      return c.json({ error: "Only a one-off task that has not ended can be marked done" }, 409);
    }
    if (!(await at.concierge.markTaskDone(taskId))) {
      return c.json({ error: "This task has already ended" }, 409);
    }
    return c.json({ ok: true });
  });

  // Cancels a reminder of the chat that no task of it has, as its row's Cancel does.
  app.post("/chats/:chatId/tasks/checks/:checkId/cancel", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    const checkId = c.req.param("checkId");
    const { checks } = await at.list.parts(at.chatId, at.owner);
    if (!checks.some((item) => item.check.id === checkId)) {
      return c.json({ error: "No such reminder in this chat" }, 404);
    }
    if (!(await at.concierge.cancelCheckByOwner(at.chatId, checkId))) {
      return c.json({ error: "No such reminder in this chat" }, 404);
    }
    return c.json({ ok: true });
  });

  // Unfollows a target whose alerts come to the chat, as its row's Unfollow does.
  app.post("/chats/:chatId/tasks/follows/unfollow", async (c) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    const body = (await c.req.json<unknown>().catch(() => null)) as {
      source?: unknown;
      target?: unknown;
    } | null;
    const source = typeof body?.source === "string" ? body.source : null;
    const target = typeof body?.target === "string" ? body.target : null;
    if (source === null || target === null) {
      return c.json({ error: "source and target must be strings" }, 400);
    }
    const { follows } = await at.list.parts(at.chatId, at.owner);
    if (!follows.some((item) => item.source === source && item.target === target)) {
      return c.json({ error: "No such follow in this chat" }, 404);
    }
    await at.concierge.following.unfollow(source, target, at.owner);
    return c.json({ ok: true });
  });

  /** Routine `routineId` when the chat's list shows it, else the response that refuses. */
  const routineOf = async (c: Context) => {
    const at = await gate(c);
    if (at instanceof Response) return at;
    const routineId = c.req.param("routineId") ?? "";
    const { routines } = await at.list.parts(at.chatId, at.owner);
    const row = routines.some((item) => item.id === routineId)
      ? await deps.routinesRepo.findById(routineId)
      : null;
    if (!row) return c.json({ error: "No such routine in this chat" }, 404);
    return row;
  };

  // Pauses or resumes a routine of the chat, as its row's Pause and Resume do.
  for (const [path, enabled] of [
    ["pause", false],
    ["resume", true],
  ] as const) {
    app.post(`/chats/:chatId/tasks/routines/:routineId/${path}`, async (c) => {
      const row = await routineOf(c);
      if (row instanceof Response) return row;
      const result = await updateRoutine(
        { routines: deps.routinesRepo, engine: deps.routineEngine },
        row.id,
        { enabled },
      );
      if (result.status === "not-found") {
        return c.json({ error: "No such routine in this chat" }, 404);
      }
      if (result.status === "refused") return c.json({ error: result.error }, 400);
      return c.json({ ok: true });
    });
  }

  // Pauses or resumes the owner's daily briefs, as their row's Pause and
  // Resume do: by the brief's own rule, which keeps a morning time and the
  // owner's saved choice in step, never as a plain routine.
  for (const [path, enabled] of [
    ["pause", false],
    ["resume", true],
  ] as const) {
    app.post(`/chats/:chatId/tasks/brief/${path}`, async (c) => {
      const at = await gate(c);
      if (at instanceof Response) return at;
      const viewer = await currentChatOwner();
      const { briefs } = await at.list.parts(at.chatId, at.owner, viewer);
      const schedules = at.concierge.briefSchedules;
      if (!briefs?.length || !schedules) {
        return c.json({ error: "No daily briefs in this chat" }, 404);
      }
      try {
        await schedules.configure(at.owner, enabled);
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
      return c.json({ ok: true });
    });
  }

  // Deletes a routine of the chat, as its row's Delete does once confirmed.
  app.delete("/chats/:chatId/tasks/routines/:routineId", async (c) => {
    const row = await routineOf(c);
    if (row instanceof Response) return row;
    // No actor: a routine an app manages is refused, as on the Routines page.
    const result = await deps.routinesRepo.deleteIfNoActiveRuns(row.id);
    switch (result.status) {
      case "not-found":
        return c.json({ error: "No such routine in this chat" }, 404);
      case "managed":
        return c.json({ error: `This routine is managed by the "${result.managedBy}" app.` }, 403);
      case "active-runs":
        return c.json({ error: "This routine is running now; try again when it ends." }, 409);
      case "deleted":
        await deps.routineEngine.deactivate(row.id);
        return c.json({ ok: true });
    }
  });

  return app;
}
