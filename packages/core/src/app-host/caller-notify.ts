// Whose phone `system:send_notification` rings: the one person the turn acts
// for, else the owner of a private chat. In a shared chat with no such person it sends
// nothing. A visitor's call never reaches the guardian:
// docs/architecture/notification-delivery.md.
import type { SessionActor } from "../access/session-actor.js";
import { WEBCHAT_CHANNEL } from "../webchat/dashboard-account.js";
import { recipientOf } from "../concierge/owners.js";
import { GUARDIAN_OWNER, type ConciergeOwner } from "../webchat/owner.js";
import type {
  NotifyContent,
  NotifyService,
  SendOutcome,
  SystemNotifyContent,
} from "../instance/notify-client.js";
import { actionExecutionContext, type ActionExecutionStore } from "../apps/actions/context.js";

/** The person and the dashboard chat behind an action's call. */
export interface ActionCaller {
  actor?: SessionActor;
  chatId: string | null;
}

export function actionCaller(
  context: Pick<ActionExecutionStore, "actor" | "channelContext"> | undefined,
): ActionCaller {
  const thread = context?.channelContext;
  return {
    actor: context?.actor,
    chatId: thread?.channel === WEBCHAT_CHANNEL && thread.threadId ? thread.threadId : null,
  };
}

/** Whom a call's push goes to: `recipient` names a visitor, and none names
 *  the guardian. `"unknown"` sends nothing: a call in a shared chat that acts
 *  for no one person, or any call a community account made. */
export type NotifyTarget = { recipient?: string } | "unknown";

/**
 * Whom a call's push goes to: the one person the turn acts for, whoever owns
 * the chat, so a visitor rings only themselves. With no such person (no one
 * acted, or more than one person's input is in the turn), a chat private to
 * one person (a Concierge chat, its task chats) rings that person, and a call
 * in a shared chat is `"unknown"` and sends nothing: it never falls back to
 * the chat's owner or the guardian. A call with no chat rings the guardian.
 * A call a community account made is `"unknown"` wherever it is, even in a
 * private chat: that account is no person, and no one's phone is its own.
 */
export async function notifyRecipient(
  caller: ActionCaller,
  privateOwnerOf: (chatId: string) => Promise<ConciergeOwner | null>,
): Promise<NotifyTarget> {
  if (caller.actor?.kind === "visitor") return { recipient: caller.actor.accountId };
  // A community account has no phone of Rome's to ring, and the guardian's is
  // not theirs.
  if (caller.actor?.kind === "community") return "unknown";
  if (caller.actor?.kind === "guardian") return { recipient: recipientOf(GUARDIAN_OWNER) };
  const owner = caller.chatId ? await privateOwnerOf(caller.chatId) : null;
  if (owner) return { recipient: recipientOf(owner) };
  return caller.chatId ? "unknown" : { recipient: recipientOf(GUARDIAN_OWNER) };
}

/**
 * Whether work with `context` may reach what belongs to the guardian as a
 * person, such as their personal data and their devices (product rule:
 * docs/product/access/between-concepts.md, requirement 5). The guardian's own
 * work may; a member, a session that names no one, and every other actor may
 * not. Work with no actor is either work no person started or a turn that
 * holds more than one person's input, which acts for no one. By the rule of
 * {@link notifyRecipient}, it may only where no one but the guardian reads
 * what it says: with no chat at all, or in a dashboard chat private to the
 * guardian. A shared chat or a chat on a connection is refused.
 */
export async function reachesGuardianOwn(
  context: Pick<ActionExecutionStore, "actor" | "channelContext">,
  privateOwnerOf: (chatId: string) => Promise<ConciergeOwner | null>,
): Promise<boolean> {
  if (context.actor) return context.actor.kind === "guardian";
  if (!context.channelContext) return true;
  const { chatId } = actionCaller(context);
  return !!chatId && (await privateOwnerOf(chatId)) === GUARDIAN_OWNER;
}

/** Sends `content` to the person `caller` stands for; sends nothing when that is unknown. */
export async function sendForCaller(
  notify: { send(content?: SystemNotifyContent): Promise<SendOutcome> },
  privateOwnerOf: (chatId: string) => Promise<ConciergeOwner | null>,
  caller: ActionCaller,
  content: NotifyContent | undefined,
): Promise<SendOutcome> {
  const target = await notifyRecipient(caller, privateOwnerOf);
  if (target === "unknown") return { kind: "recipient_unknown" };
  if (target.recipient === undefined) return notify.send(content);
  return notify.send({ ...content, recipient: target.recipient });
}

/**
 * The main-process `NotifyService` for `system:send_notification`: it reads the
 * calling action's context, which a worker's call carries over IPC instead.
 */
export function callerNotifyService(
  notify: { send(content?: SystemNotifyContent): Promise<SendOutcome> },
  privateOwnerOf: (chatId: string) => Promise<ConciergeOwner | null>,
): NotifyService {
  return {
    send: (content) =>
      sendForCaller(
        notify,
        privateOwnerOf,
        actionCaller(actionExecutionContext.getStore()),
        content,
      ),
  };
}
