// Who writes in a task chat: only its own turns. A message anything else sends
// there, such as a routine's, starts no turn, so the Concierge never hears of
// it and the guardian never reads it (docs/architecture/concierge.md). A leaf
// module, so the routine and action layers can ask without loading the
// Concierge.

import type { ThreadContext } from "@rome-os/app-runtime";
import { TASK_CHAT_TRIGGER_KIND } from "./privacy.js";

/** Why Rome refuses a message into a task chat, and what to do instead. */
export const TASK_CHAT_SEND_REFUSAL =
  "Only a task chat's own turns write in it: a message sent there from a routine, an app or another chat starts no turn, so its Concierge never hears of it and the guardian never reads it. To tell the guardian something at a later time, the task chat says so in its answer and the Concierge sets it, with `defer` once or a task's schedule again and again. A task chat that comes back to its own work later uses `defer`.";

/** Whether a dashboard chat is a task chat the Concierge started. */
export function isTaskChat(chat: { triggerKind?: string | null } | null | undefined): boolean {
  return chat?.triggerKind === TASK_CHAT_TRIGGER_KIND;
}

/**
 * The dashboard chat a `system:send_message` call puts a message in, or null
 * for any other action or channel. Other sends into a chat, such as
 * `system:resume_session` or `system:send_user_message`, start a turn there.
 */
export function webchatMessageTarget(
  actionName: string,
  args: Record<string, unknown>,
): string | null {
  if (actionName.replace(/^system:/, "") !== "send_message") return null;
  if (args.channel !== "webchat" && args.platform !== "webchat") return null;
  return typeof args.threadId === "string" && args.threadId ? args.threadId : null;
}

/**
 * Refuses a message into a task chat that the chat's own turn does not send.
 * `from` is the chat the sending action runs in; a routine's fire runs in
 * none. Any other chat, and any other channel, passes.
 */
export function taskChatSendGuard(isTaskChatId: (chatId: string) => Promise<boolean>) {
  return async (
    target: { platform: string } | string,
    chatId: string,
    from: Pick<ThreadContext, "channel" | "threadId"> | undefined,
  ): Promise<void> => {
    const webchat =
      typeof target === "string" ? target === "webchat" : target.platform === "webchat";
    if (!webchat) return;
    if (from?.channel === "webchat" && from.threadId === chatId) return;
    if (await isTaskChatId(chatId)) throw new Error(TASK_CHAT_SEND_REFUSAL);
  };
}
