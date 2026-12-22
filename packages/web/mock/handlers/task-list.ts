import { http, HttpResponse } from "msw";
import {
  type TaskLinksResponse,
  type TaskListParts,
  type TaskListResponse,
  groupTaskPanel,
  pageTaskList,
} from "@rome/api-types/task-list";
import type { ConciergeTaskDto } from "@rome/api-types/concierge";
import { taskStatus } from "@rome/api-types/concierge-task-status";
import { CONCIERGE_CHAT_ID } from "@/hooks/use-concierge";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A task row as the server sends it, with the status Rome derived for it. */
function task(
  id: string,
  title: string,
  status: NonNullable<ConciergeTaskDto["status"]>,
  extra: Partial<ConciergeTaskDto> = {},
): ConciergeTaskDto {
  const now = Date.now();
  const endReason = extra.endReason ?? (status === "ended" ? "done" : null);
  return {
    id,
    title,
    status,
    endReason,
    waitingSince: null,
    openWait: null,
    laterAt: null,
    chat: { id: `mock-task-chat-${id}`, name: title },
    conciergeChat: { id: CONCIERGE_CHAT_ID, name: "Main chat", main: true },
    sourceMessageId: null,
    createdAt: now - 3 * HOUR,
    updatedAt: now - 10 * MINUTE,
    completedAt: status === "ended" ? now - 2 * HOUR : null,
    archivedAt: null,
    notSynced: false,
    ...extra,
  };
}

/**
 * The main chat's work: a row of every kind in every group it can be in, so
 * each group and each row menu shows. Other chats have none.
 */
function fixture(): TaskListParts {
  const now = Date.now();
  return {
    tasks: [
      {
        kind: "task",
        task: task("launch-email", "Draft launch email", "needs_you", {
          chat: { id: "mock-task-question", name: "Draft launch email" },
          waitingSince: now - 20 * MINUTE,
          openWait: { kind: "approval", id: "approval-1", since: now - 20 * MINUTE },
        }),
        schedule: null,
        check: null,
      },
      {
        kind: "task",
        task: task("table", "Book a table for Friday", "needs_you", {
          waitingSince: Date.now() - 12 * MINUTE,
          openWait: { kind: "approval", id: "approval-2", since: Date.now() - 12 * MINUTE },
          sourceMessageId: `${CONCIERGE_CHAT_ID}-pm-2`,
        }),
        schedule: null,
        check: null,
      },
      {
        // A scheduled task whose run waits on its owner.
        kind: "task",
        task: task("weekly-report", "Weekly expense report", "needs_you", {
          waitingSince: now - 45 * MINUTE,
          openWait: {
            kind: "card",
            id: "card-1",
            messageId: "card-1",
            render: null,
            since: now - 45 * MINUTE,
          },
        }),
        schedule: { at: "17:00", days: ["fri"] },
        check: null,
      },
      {
        kind: "task",
        task: task("pr-review", "Review the open pull requests", "active"),
        schedule: null,
        check: null,
      },
      {
        // A scheduled task's run under way.
        kind: "task",
        task: task("inbox-sweep", "Sweep the inbox", "active", { updatedAt: now - 2 * MINUTE }),
        schedule: { at: "07:30", days: null },
        check: null,
      },
      {
        kind: "task",
        task: task("visa", "Check the visa appointment", "later", { laterAt: now + 20 * MINUTE }),
        schedule: null,
        check: { id: "check-visa", at: now + 20 * MINUTE, recurring: false },
      },
      {
        kind: "task",
        task: task("morning-brief", "Morning brief", "later", { laterAt: now + 14 * HOUR }),
        schedule: { at: "08:00", days: ["mon", "tue", "wed", "thu", "fri"] },
        check: { id: "run-morning-brief", at: now + 14 * HOUR, recurring: true },
      },
      {
        kind: "task",
        task: task("hotel", "Compare hotels near Alfama", "ended"),
        schedule: null,
        check: null,
      },
      {
        kind: "task",
        task: task("passport", "Renew the passport", "ended", { endReason: "stopped" }),
        schedule: null,
        check: null,
      },
      {
        kind: "task",
        task: task("lease", "Summarize the lease penalties", "ended", { endReason: "failed" }),
        schedule: null,
        check: null,
      },
      {
        kind: "task",
        task: task("refund", "Ask for the train refund", "ended", { endReason: "no_response" }),
        schedule: null,
        check: null,
      },
    ],
    checks: [
      {
        kind: "check",
        check: {
          id: "check-package",
          name: "See if the package shipped",
          at: now + 3 * HOUR,
          waitingFor: null,
          taskId: null,
          taskTitle: null,
        },
      },
      {
        kind: "check",
        check: {
          id: "check-landlord",
          name: "Reply when the landlord writes back",
          at: now + 2 * 24 * HOUR,
          waitingFor: "an email from the landlord",
          taskId: null,
          taskTitle: null,
        },
      },
    ],
    follows: [
      {
        kind: "follow",
        source: "github",
        label: "GitHub",
        target: "rome-os/rome",
        state: "active",
        digestTimes: [],
        nextAt: null,
      },
      {
        kind: "follow",
        source: "google",
        label: "Gmail",
        target: "billing@acme.example",
        state: "active",
        digestTimes: [],
        nextAt: null,
      },
      {
        kind: "follow",
        source: "calendar",
        label: "iPhone Calendar",
        target: "",
        state: "active",
        digestTimes: [],
        nextAt: null,
      },
    ],
    routines: [
      {
        kind: "routine",
        id: "routine-daily-summary",
        name: "Daily summary",
        trigger: { type: "schedule", localTime: "21:00", rrule: "FREQ=DAILY", date: null },
        enabled: true,
        nextRunAt: now + 6 * HOUR,
        lastRun: { status: "error", firedAt: now - 18 * HOUR },
      },
      {
        // Made by a task chat's agent before scheduled tasks; its task has ended.
        kind: "routine",
        id: "routine-rome-releases",
        name: "Summarize Rome releases",
        trigger: { type: "schedule", localTime: "10:00", rrule: "FREQ=DAILY", date: null },
        enabled: true,
        nextRunAt: now + 19 * HOUR,
        lastRun: { status: "success", firedAt: now - 5 * HOUR },
        fromTask: { id: "task-rome-releases", title: "Rome releases" },
      },
      {
        kind: "routine",
        id: "routine-plants",
        name: "Remind me to water the plants",
        trigger: {
          type: "schedule",
          localTime: "19:00",
          rrule: null,
          date: new Date(now + 26 * HOUR).toISOString().slice(0, 10),
        },
        enabled: true,
        nextRunAt: now + 26 * HOUR,
        lastRun: null,
      },
      {
        kind: "routine",
        id: "routine-invoices",
        name: "File new invoices",
        trigger: { type: "event-bus", eventName: "gmail.invoice" },
        enabled: true,
        nextRunAt: null,
        lastRun: { status: "success", firedAt: now - 30 * HOUR },
      },
      {
        kind: "routine",
        id: "routine-weekly-review",
        name: "Weekly review",
        trigger: {
          type: "schedule",
          localTime: "10:00",
          rrule: "FREQ=WEEKLY;BYDAY=SU",
          date: null,
        },
        enabled: false,
        nextRunAt: null,
        lastRun: { status: "success", firedAt: now - 6 * 24 * HOUR },
      },
    ],
    briefs: [{ kind: "brief", times: ["09:00", "18:00"], enabled: true, nextAt: now + 3 * HOUR }],
  };
}

/** Each chat's work, made on first read and changed by the tab's actions. */
const stores = new Map<string, TaskListParts>();
const partsOf = (chatId: string): TaskListParts => {
  let parts = stores.get(chatId);
  if (!parts) {
    parts =
      chatId === CONCIERGE_CHAT_ID
        ? fixture()
        : { tasks: [], checks: [], follows: [], routines: [] };
    stores.set(chatId, parts);
  }
  return parts;
};

const notFound = (what: string) =>
  HttpResponse.json({ error: `No such ${what} in this chat` }, { status: 404 });

export const taskListHandlers = [
  http.get("/api/chats/:chatId/tasks", ({ params, request }) => {
    const chatId = String(params.chatId);
    const query = new URL(request.url).searchParams;
    return HttpResponse.json({
      chatId,
      groups: pageTaskList(groupTaskPanel(partsOf(chatId)), query.get("endedBefore") ?? undefined),
    } satisfies TaskListResponse);
  }),
  // The task chats a message's task links name, by their ids.
  http.get("/api/chats/:chatId/task-links", ({ params, request }) => {
    const ids = (new URL(request.url).searchParams.get("ids") ?? "").split(",");
    const tasks = partsOf(String(params.chatId)).tasks.flatMap((item) =>
      ids.includes(item.task.chat.id)
        ? [
            {
              id: item.task.chat.id,
              name: item.task.chat.name,
              status: item.task.status ?? "active",
              endReason: item.task.endReason ?? null,
            },
          ]
        : [],
    );
    return HttpResponse.json({ tasks } satisfies TaskLinksResponse);
  }),
  // Held open without events: the tab reads again after its own actions.
  http.get("/api/chats/:chatId/tasks/events", () => {
    const stream = new ReadableStream({ start() {} });
    return new HttpResponse(stream, { headers: { "Content-Type": "text/event-stream" } });
  }),
  http.post("/api/chats/:chatId/tasks/:taskId/stop", ({ params }) => {
    const item = partsOf(String(params.chatId)).tasks.find(
      (found) => found.task.id === params.taskId,
    );
    if (!item) return notFound("task");
    const now = Date.now();
    // Stopped is a fact; Rome's own rule says what status it gives.
    const stopped = taskStatus(
      {
        stoppedAt: now,
        waitingSince: null,
        running: false,
        reportPending: false,
        laterAt: null,
        lastOutcome: null,
      },
      now,
    );
    item.task = {
      ...item.task,
      ...stopped,
      openWait: null,
      completedAt: now,
    };
    item.check = null;
    item.schedule = null;
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/chats/:chatId/tasks/:taskId/done", ({ params }) => {
    const item = partsOf(String(params.chatId)).tasks.find(
      (found) => found.task.id === params.taskId,
    );
    if (!item || item.schedule !== null || item.task.status === "ended") {
      return notFound("one-off task");
    }
    const now = Date.now();
    // Marked done is a stop that ends done; Rome's own rule says what status it gives.
    const done = taskStatus(
      {
        stoppedAt: now,
        waitingSince: null,
        running: false,
        reportPending: false,
        laterAt: null,
        lastOutcome: "done_by_owner",
      },
      now,
    );
    item.task = {
      ...item.task,
      ...done,
      openWait: null,
      completedAt: now,
    };
    item.check = null;
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/chats/:chatId/tasks/checks/:checkId/cancel", ({ params }) => {
    const parts = partsOf(String(params.chatId));
    const left = parts.checks.filter((item) => item.check.id !== params.checkId);
    if (left.length === parts.checks.length) return notFound("reminder");
    parts.checks = left;
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/chats/:chatId/tasks/follows/unfollow", async ({ params, request }) => {
    const { source, target } = (await request.json()) as { source: string; target: string };
    const parts = partsOf(String(params.chatId));
    const left = parts.follows.filter((item) => item.source !== source || item.target !== target);
    if (left.length === parts.follows.length) return notFound("follow");
    parts.follows = left;
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/chats/:chatId/tasks/routines/:routineId/:what", ({ params }) => {
    const item = partsOf(String(params.chatId)).routines.find(
      (found) => found.id === params.routineId,
    );
    if (!item || (params.what !== "pause" && params.what !== "resume")) return notFound("routine");
    item.enabled = params.what === "resume";
    item.nextRunAt = item.enabled ? Date.now() + 20 * HOUR : null;
    return HttpResponse.json({ ok: true });
  }),
  http.post("/api/chats/:chatId/tasks/brief/:what", ({ params }) => {
    const item = partsOf(String(params.chatId)).briefs?.[0];
    if (!item || (params.what !== "pause" && params.what !== "resume")) return notFound("brief");
    item.enabled = params.what === "resume";
    item.nextAt = item.enabled ? Date.now() + 3 * HOUR : null;
    return HttpResponse.json({ ok: true });
  }),
  http.delete("/api/chats/:chatId/tasks/routines/:routineId", ({ params }) => {
    const parts = partsOf(String(params.chatId));
    const left = parts.routines.filter((item) => item.id !== params.routineId);
    if (left.length === parts.routines.length) return notFound("routine");
    parts.routines = left;
    return HttpResponse.json({ ok: true });
  }),
];
