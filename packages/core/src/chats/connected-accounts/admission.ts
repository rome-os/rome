/**
 * Admission: whether a channel's subscribers may hear a message that arrived
 * on one of its Connections. It runs
 * once per message, before any subscriber hears it, which is what gives the
 * inbound port rule R1.
 */

import type { ChannelMessage } from "@rome-os/app-runtime";
import type { Message } from "@rome/api-types/message";
import { DeliveryRefused } from "../../connections/types.js";
import type { Messages } from "../history/messages.js";
import { KeyedMutex } from "../../lib/keyed-mutex.js";
import { createLogger } from "../../logger.js";
import type { Entry } from "../../participation/entry.js";

const log = createLogger("channel-admission");

/** Decides whether subscribers may hear a message from one Connection. `listening`
 *  is whether Rome listens in the space it was said in. */
export type Admission = (
  connectionId: string,
  connectionKind: string,
  message: ChannelMessage,
  listening: boolean,
) => Promise<boolean>;

/** A step that runs on every page a channel's history answers, read from the
 *  platform or from a copy Rome keeps of it, and finishes before the page is
 *  handed on. It changes no message and drops none. Admission's sibling for
 *  messages read back rather than heard live. */
export interface ReadBack {
  /** A page `Messages.query` answers. */
  messages(page: readonly ChannelMessage[]): Promise<void>;
  /** A page a per-account read answers, for a person's timeline. */
  entries(page: readonly Message[]): Promise<void>;
}

/**
 * `messages` with `readBack` run on every page each of its reads answers
 * before the page is returned. `count` hands on no message, so it runs
 * unchanged.
 */
export function readingBack(messages: Messages, readBack: ReadBack): Messages {
  const byAccount = messages.byAccount;
  return {
    ...(messages.live === undefined ? {} : { live: messages.live }),
    async query(request) {
      const page = await messages.query(request);
      await readBack.messages(page);
      return page;
    },
    byAccount: byAccount && {
      async read(request) {
        const page = await byAccount.read(request);
        await readBack.entries(page);
        return page;
      },
      count: (accounts) => byAccount.count(accounts),
      async latest(accounts) {
        const head = await byAccount.latest(accounts);
        if (head) await readBack.entries([head]);
        return head;
      },
    },
  };
}

/** How long one admission may hold its conversation. Admission is a few
 *  database reads, so fifteen seconds means the database is stuck. */
export const ADMISSION_TIMEOUT_MS = 15_000;

/** An admission that ran past {@link ADMISSION_TIMEOUT_MS}. The message was
 *  not admitted, so its delivery is not accepted and the platform may deliver
 *  it again. */
export class AdmissionTimedOut extends DeliveryRefused {
  constructor(timeoutMs: number) {
    super(`not admitted: admission ran past ${timeoutMs}ms`);
    this.name = "AdmissionTimedOut";
  }
}

/** Whether a message from one Connection is let in, and as whom. `installation`
 *  is the sender's, as `MessageSender.installation` reports it. */
export type MessageEntry = (
  connectionId: string,
  message: ChannelMessage,
  installation: string | undefined,
) => Promise<Entry>;

/** What is known of a message beside its content. */
interface Arrival {
  listening: boolean;
  installation: string | undefined;
}

export interface OrderedAdmissionOptions {
  admissionTimeoutMs?: number;
}

/**
 * Admits a Connection's messages one at a time per conversation.
 *
 * Admission awaits the database, and pooled queries can finish in either
 * order. Each message's admission waits for the previous one in its
 * conversation, and an admitted message is handed on before the next
 * admission begins, so subscribers hear a conversation in arrival order. An
 * admission therefore holds up its conversation's next message for as long as
 * it runs, so it waits only on its reads. An admission that runs past the timeout fails closed: the
 * message is not admitted, its delivery rejects with {@link AdmissionTimedOut},
 * and the next one proceeds in order.
 */
export class OrderedAdmission {
  private readonly admissions = new KeyedMutex();

  constructor(
    private readonly admit?: Admission,
    private readonly options: OrderedAdmissionOptions = {},
    private readonly entry?: MessageEntry,
  ) {}

  /** Hands `message` to `hear` once it is admitted, with the entry's answer,
   *  asked once, after admission. Resolves when `hear` has
   *  finished, or at once for a message admission refuses; rejects with
   *  {@link AdmissionTimedOut} when admission runs past its time. The
   *  conversation is released as soon as `hear` starts. `listening` is handed to
   *  admission, and `installation`, the sender's, to the entry. */
  async deliver(
    connection: { id: string; connectionKind: string },
    message: ChannelMessage,
    hear: (message: ChannelMessage, entry: Entry | undefined) => Promise<unknown>,
    arrival: Arrival,
  ): Promise<void> {
    if (!this.admit && !this.entry) {
      await hear(message, undefined);
      return;
    }
    const key = `${connection.id}\0${message.chatId}`;
    // The handlers' completion is returned inside an object so the
    // conversation is released once they start, not once they finish.
    const started = await this.admissions.runExclusive(key, async () => {
      const admitted = await this.admitWithin(connection, message, arrival);
      return admitted && { handled: hear(message, admitted.entry) };
    });
    if (started) await started.handled;
  }

  private async admitWithin(
    connection: { id: string; connectionKind: string },
    message: ChannelMessage,
    { listening, installation }: Arrival,
  ): Promise<{ entry: Entry | undefined } | null> {
    const timeoutMs = this.options.admissionTimeoutMs ?? ADMISSION_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        log.warn("admission timed out; message not admitted", {
          connectionId: connection.id,
          chatId: message.chatId,
          messageId: message.messageId,
          timeoutMs,
        });
        reject(new AdmissionTimedOut(timeoutMs));
      }, timeoutMs);
    });
    const admitting = async () => {
      const admit = this.admit;
      if (admit && !(await admit(connection.id, connection.connectionKind, message, listening)))
        return null;
      return { entry: await this.entry?.(connection.id, message, installation) };
    };
    try {
      return await Promise.race([admitting(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }
}
