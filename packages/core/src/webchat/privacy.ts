// Which dashboard chats are a Concierge's, and whose. A leaf
// module, so the chat, action and storage layers can ask without loading the
// Concierge.

import { CONCIERGE_CHAT_ID } from "@rome/api-types/concierge";
import { type SQL, sql } from "drizzle-orm";
import type { ChildSessionInheritance } from "../sessions/session-records.js";
import { type ConciergeOwner, ownerOf } from "./owner.js";

/** The canonical id of the core agent behind the Concierge conversation. */
export const CONCIERGE_AGENT_ID = "core:concierge";
/**
 * The canonical id of the core agent of a visitor chat: a visitor's one chat
 * with a shared app (docs/domains/chats.md#visitor-chat).
 */
export const APP_VISITOR_AGENT_ID = "core:app-visitor";
/** `rome_sessions.trigger_kind` of a task chat Concierge started. */
export const TASK_CHAT_TRIGGER_KIND = "concierge";
/**
 * `rome_sessions.trigger_kind` of a child session (a fork, a subagent) of a
 * private chat, marked when it is made, so it stays private to that chat's
 * owner after the chat it came from is gone.
 */
export const PRIVATE_CHILD_TRIGGER_KIND = "concierge_fork";

/** A child session of a private chat is marked private to its owner. */
export const privateChildren: ChildSessionInheritance = {
  triggerKindUnder: (parent) =>
    privateOwnerOf(parent) !== null ? PRIVATE_CHILD_TRIGGER_KIND : null,
};

/**
 * Whether an agent is a Concierge: the Concierge, or the Concierge a visitor
 * of a shared app talks with (`core:app-visitor`), whose chats are Concierge
 * chats too, with the limits its `appOnly` policy sets.
 */
export function isConciergeAgent(agentName: string | null | undefined): boolean {
  return (
    agentName === CONCIERGE_AGENT_ID ||
    agentName === "concierge" ||
    agentName === APP_VISITOR_AGENT_ID
  );
}

/** Whether a dashboard chat is a task chat the Concierge started. */
export function isTaskChat(chat: { triggerKind?: string | null } | null | undefined): boolean {
  return chat?.triggerKind === TASK_CHAT_TRIGGER_KIND;
}

/** Whether a dashboard chat is a Concierge chat: the main chat, a topic chat, or a visitor chat. */
export function isConciergeChat(
  chat: { id: string; agentName?: string | null } | null | undefined,
): boolean {
  return !!chat && (chat.id === CONCIERGE_CHAT_ID || isConciergeAgent(chat.agentName));
}

/** Whether a dashboard chat is a visitor chat, the Concierge chat of a visitor of a shared app. */
export function isVisitorChat(chat: { agentName?: string | null } | null | undefined): boolean {
  return chat?.agentName === APP_VISITOR_AGENT_ID;
}

/**
 * The one person a chat is private to: a Concierge chat's owner, the owner of
 * a task chat a Concierge started, a visitor chat's visitor, and the owner of
 * a child session of any of them (a fork, a subagent). Null for any other
 * chat, which every dashboard user may open.
 */
export function privateOwnerOf(
  chat:
    | {
        id: string;
        agentName?: string | null;
        ownerKey?: string | null;
        triggerKind?: string | null;
      }
    | null
    | undefined,
): ConciergeOwner | null {
  if (!chat) return null;
  if (
    isConciergeChat(chat) ||
    isVisitorChat(chat) ||
    chat.triggerKind === TASK_CHAT_TRIGGER_KIND ||
    chat.triggerKind === PRIVATE_CHILD_TRIGGER_KIND
  ) {
    return ownerOf(chat);
  }
  return null;
}

/** What the privacy check reads of a chat. */
export interface ChatPrivacyRow {
  id: string;
  agentName?: string | null;
  ownerKey?: string | null;
  triggerKind?: string | null;
}

/** Whether a chat is in what Rome shows `owner`: any chat but another person's
 * Concierge, task or visitor chat. */
export function canOpen(chat: ChatPrivacyRow | null | undefined, owner: string | null): boolean {
  const privateTo = privateOwnerOf(chat);
  return privateTo === null || privateTo === owner;
}

/** The columns of a chat row {@link shownSql} reads. */
export interface ShownColumns {
  id: SQL | unknown;
  agentName: SQL | unknown;
  ownerKey: SQL | unknown;
  triggerKind: SQL | unknown;
}

/**
 * The chats a list or a search shows `owner`, as a query condition: every
 * common chat, and their own Concierge, task and visitor chats. Anyone opens
 * any chat by its id.
 */
export function shownSql(chat: ShownColumns, owner: string | null): SQL {
  const isConcierges = sql`(${chat.id} = ${CONCIERGE_CHAT_ID}
    OR coalesce(${chat.agentName}, '') IN (${CONCIERGE_AGENT_ID}, 'concierge', ${APP_VISITOR_AGENT_ID})
    OR coalesce(${chat.triggerKind}, '') IN (${TASK_CHAT_TRIGGER_KIND}, ${PRIVATE_CHILD_TRIGGER_KIND}))`;
  return owner === null
    ? sql`NOT ${isConcierges}`
    : sql`(NOT ${isConcierges} OR coalesce(${chat.ownerKey}, 'guardian') = ${owner})`;
}
