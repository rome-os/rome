// Collects every connected mailbox: takes each new mail's event, reads the mail
// through its connection, stores its metadata, and hands it on to Following.
// Contract: docs/architecture/source-records.md.

import type { Following } from "../concierge/following.js";
import { MAIL_TOPICS } from "../connections/mail-watch.js";
import { type Connections, pullOf } from "../connections/pull-actions.js";
import {
  sourceRecordKey,
  type SourceRecordsRepository,
} from "../db/repositories/source-records.js";
import type { DeliveryAnswer } from "../events/deliveries.js";
import type { Event } from "../events/events.js";
import { createLogger } from "../logger.js";

const log = createLogger("mail-collector");

const READ_MS = 30_000;
/** Mail nobody kept by the time it is read. */
const NOT_KEPT = ["spam", "deleted"];

export interface MailCollectorDeps {
  connections: Connections;
  records: Pick<SourceRecordsRepository, "put">;
  /** Hands on a stored mail. When it throws, the mail is delivered, stored and handed on again. */
  send: Following["send"];
}

/**
 * Collects the mail that `event` names. Taken only once it is stored and handed
 * on. A failure throws, and the event is delivered again later.
 */
export async function collectMail(
  { connections, records, send }: MailCollectorDeps,
  event: Event,
): Promise<DeliveryAnswer> {
  const { messageId, emailAddress, connectionId } = event.data;
  if (typeof messageId !== "string" || typeof emailAddress !== "string" || !emailAddress.trim())
    return "rejected";
  const account = emailAddress.trim().toLowerCase();
  const connected = connections.all().filter((c) => c.state());
  // One raised before events said their connection is of the topic's only one.
  const connection = connected.find((c) =>
    connectionId
      ? c.id === connectionId
      : Object.entries(MAIL_TOPICS).some(
          ([kind, topic]) => kind === c.connectionKind && topic === event.topic,
        ),
  );
  // The mail waits, and a connection that is made or fixed asks for it again.
  if (!connection) return "not_yet";
  const kind = connection.connectionKind;
  const notCollected = (reason: string): DeliveryAnswer => {
    log.info("mail not collected", { kind, reason });
    return "rejected";
  };
  // An earlier connection's mail, whose records went when it was disconnected.
  if (connection.createdAt > event.publishedAt) return notCollected("of an earlier connection");
  const pull = await pullOf(connections, connection.id);
  if (!pull) return "not_yet";
  let mail;
  try {
    [mail] = await pull.read([messageId], AbortSignal.timeout(READ_MS));
  } catch (error) {
    // Found broken by this read: it waits as above, without counting a failure.
    if (connection.state() !== "working") return "not_yet";
    throw error;
  }
  if (!mail) return notCollected("gone");
  const { id, state, item } = mail;
  if (state.some((is) => NOT_KEPT.includes(is))) return notCollected("spam or deleted");
  const { at, title, summary, url } = item;
  const { from, thread, byYou = false, addressedTo = "other" } = item.hints;
  const labels = [...state, ...item.hints.labels];
  records.put({
    source: kind,
    account,
    connectionId: connection.id,
    messageId: id,
    threadId: thread ?? null,
    actorName: from ?? "",
    subject: title,
    excerpt: summary,
    url: url ?? null,
    byYou,
    addressedTo,
    labels,
    occurredAt: new Date(at || event.publishedAt),
  });
  await send(kind, [
    {
      id: `${kind}:${account}:${id}`,
      kind: "New mail",
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      url,
      from,
      target: account,
      account,
      addressedTo,
      byYou,
      labels,
      recordKey: sourceRecordKey(connection.id, id),
    },
  ]);
  return "taken";
}
