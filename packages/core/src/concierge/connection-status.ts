// The status Rome derives for a guardian message (docs/domains/chats.md#status),
// as a chat on one of Rome's connected accounts shows it. The dashboard draws
// the status itself; a platform such as Discord or Slack draws none, so the
// account's own reaction on the message shows it: 👀 while the Concierge works
// on it, ⚠️ once that work failed, and none once it has no status. Where the
// account takes no reaction, a failure is said once instead, as a short reply,
// so the message is never left without a sign.

import type { ConciergeMessageStatus } from "@rome/api-types/concierge";
import { createLogger } from "../logger.js";

const log = createLogger("concierge-connection-status");

/** The reaction each status shows on a platform. */
const STATUS_REACTIONS: Readonly<Record<ConciergeMessageStatus, string>> = {
  working: "👀",
  failed: "⚠️",
};

/** What says a failure where the account takes no reaction: its turn's, or a task's made for it. It names no cause. */
export const FAILED_NOTICE = "⚠️ Something went wrong with this request.";

/** What answers a message a turn left unanswered where the account takes no ✅ (docs/domains/chats.md#reaction). */
export const HANDLED_NOTICE = "✅";

/** A chat on a connection. */
export interface ConnectionStatusChat {
  id: string;
  channel: string;
  threadId: string;
}

export interface ConnectionStatusDeps {
  /** The chat on a connection `chatId` is, or null for any other chat. */
  chatOf: (chatId: string) => Promise<ConnectionStatusChat | null>;
  /** Reacts with `emoji` as the account. Answers false when the account takes no reaction. */
  add: (chat: ConnectionStatusChat, messageKey: string, emoji: string) => Promise<boolean>;
  remove: (chat: ConnectionStatusChat, messageKey: string, emoji: string) => Promise<void>;
  /** Says `text` in the chat, as a reply to the message keyed `messageKey`. */
  say: (chat: ConnectionStatusChat, messageKey: string, text: string) => Promise<void>;
}

export class ConnectionStatusMarks {
  /** The reaction each message shows for its status, by chat and message. */
  private readonly shown = new Map<string, string>();
  /** Each message's changes, one after the other, so an add never overtakes its removal. */
  private readonly pending = new Map<string, Promise<void>>();
  /** The messages whose failure was said rather than shown, so it is said once. */
  private readonly told = new Set<string>();

  constructor(private readonly deps: ConnectionStatusDeps) {}

  /** Message `messageKey` of chat `chatId` has status `status` now, or none. */
  statusChanged(
    chatId: string,
    messageKey: string,
    status: ConciergeMessageStatus | null,
  ): Promise<void> {
    const key = `${chatId}\u0000${messageKey}`;
    const next = (this.pending.get(key) ?? Promise.resolve())
      .then(() => this.show(key, chatId, messageKey, status))
      .catch((error: unknown) =>
        log.warn("message status not shown on its platform", {
          chatId,
          status,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    this.pending.set(key, next);
    void next.then(() => {
      if (this.pending.get(key) === next) this.pending.delete(key);
    });
    return next;
  }

  private async show(
    key: string,
    chatId: string,
    messageKey: string,
    status: ConciergeMessageStatus | null,
  ): Promise<void> {
    const was = this.shown.get(key);
    const want = status ? STATUS_REACTIONS[status] : undefined;
    // A failure is said once; a message that leaves it may fail anew.
    if (status !== "failed") this.told.delete(key);
    if (was === want || (status === "failed" && this.told.has(key))) return;
    const chat = await this.deps.chatOf(chatId);
    if (!chat) return;
    if (was) {
      // A 👀 the platform will not take off never keeps a failure from showing.
      await this.deps.remove(chat, messageKey, was).catch((error: unknown) => {
        if (status !== "failed") throw error;
        log.warn("working reaction not taken off a failed message", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      this.shown.delete(key);
    }
    if (!want) return;
    const shown = await this.deps.add(chat, messageKey, want).catch((error: unknown) => {
      // Only a failure is said when its reaction cannot go on.
      if (status !== "failed") throw error;
      log.warn("failure reaction refused; saying it instead", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    });
    if (shown) {
      this.shown.set(key, want);
    } else if (status === "failed") {
      await this.deps.say(chat, messageKey, FAILED_NOTICE);
      this.told.add(key);
    }
  }
}
