import { retiredEventService } from "../events/retired-events.js";
import { createLogger } from "../logger.js";
import { RESUME_SESSION_ACTION } from "./defer.js";
import { systemRoutineOf } from "./system-routine.js";
import type { Trigger } from "./types.js";

const log = createLogger("retired-event-routines");

interface RetiredRoutineRow {
  id: string;
  name: string;
  key: string | null;
  trigger: unknown;
  actionName: string;
}

/**
 * Pauses every enabled routine that waits for a retired event, once `tell` has
 * told its owner. One whose owner could not be told stays on for the next boot,
 * so `tell` must be safe to repeat. Call before the routine engine starts.
 *
 * Two kinds are left out: a `defer` wait, which its trigger ends by waking the
 * chat (event-bus-trigger-provider.ts), and Rome's own follow routines, which
 * end with their follow.
 */
export async function pauseRetiredEventRoutines<Row extends RetiredRoutineRow>(deps: {
  routines: {
    findEnabled(): Promise<Row[]>;
    update(id: string, data: { enabled: boolean }): Promise<unknown>;
  };
  tell(routine: Row, service: string): Promise<void>;
}): Promise<void> {
  for (const routine of await deps.routines.findEnabled()) {
    const trigger = routine.trigger as Trigger;
    if (trigger.type !== "event-bus") continue;
    const service = retiredEventService(trigger.eventName);
    if (!service || systemRoutineOf(routine.key)) continue;
    if (trigger.once && routine.actionName === RESUME_SESSION_ACTION) continue;
    try {
      await deps.tell(routine, service);
      await deps.routines.update(routine.id, { enabled: false });
      log.info("routine on a retired event paused", { routineId: routine.id, service });
    } catch (error) {
      log.warn("routine on a retired event not paused", {
        routineId: routine.id,
        service,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** What the owner of a paused routine reads, in the guardian's language. */
export function retiredEventNotice(name: string, service: string, language: string | null): string {
  return language?.startsWith("zh")
    ? `自动任务「${name}」已暂停：它等的是 ${service} 的事件，Rome 已经不再接收了。想继续的话，先在「设置 → 连接」里连接 ${service}，再让我改成定时去看。`
    : `I paused the routine "${name}". It waited for ${service} events, which Rome no longer receives. To keep it going, connect ${service} in Settings → Connections, then ask me to check ${service} on a schedule instead.`;
}
