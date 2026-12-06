// Who may read a Computer Use approval's result: its status, the macOS
// permissions it misses, and the device, scope and request it names. Only the
// guardian reading from the chat that asked may. That chat was
// guardian-exclusive when it asked, so the guardian was its only reader then,
// and a member invited later, a member removed while watching, another chat,
// the Routines page and a share link all get the generic result.
//
// Every exit that hands approval data to a reader asks `readsApproval`: chat
// history and live chat events, share snapshots, and routine run history read
// by an agent tool or over HTTP (routines/runs.ts shapes a run's generic
// result). The asking chat's own resume reads the stored event directly and is
// not a reader here.

import type { ComputerAccessHiddenPart } from "@rome/api-types/chat";

/** Who reads, and from which chat. */
export interface ApprovalReader {
  /** The chat the read comes from; null for a read from no chat, such as the
   *  Routines page or a share link. */
  chatId: string | null;
  /** Whether the reader is the guardian. */
  guardian: boolean;
}

/** A reader who sees only the generic result. */
export const OUTSIDE_READER: ApprovalReader = { chatId: null, guardian: false };

/** Whether `reader` may read the result of an approval that `askingChatId` asked for. */
export function readsApproval(
  askingChatId: string | null | undefined,
  reader: ApprovalReader,
): boolean {
  return !!askingChatId && reader.guardian && reader.chatId === askingChatId;
}

const hiddenCard: ComputerAccessHiddenPart = { type: "computer_access", hidden: true };

/**
 * A message's stored content as `reader` may see it, the message being said
 * in `chatId`. A Computer Use card becomes the hidden card for any reader the
 * rule refuses. Content that holds no card is returned unchanged.
 */
export function approvalCardsFor(
  content: string,
  chatId: string | null,
  reader: ApprovalReader,
): string {
  if (!content.includes('"computer_access"') || readsApproval(chatId, reader)) return content;
  let parts: unknown;
  try {
    parts = JSON.parse(content);
  } catch {
    return content;
  }
  if (!Array.isArray(parts)) return content;
  return JSON.stringify(
    parts.map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "computer_access"
        ? hiddenCard
        : part,
    ),
  );
}
