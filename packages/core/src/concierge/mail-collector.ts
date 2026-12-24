// Brings new mail to Following: takes each new mail's event and, when someone
// follows the mailbox, reads the mail through its connection and hands it on.
// Keeps no copy of it. Contract: docs/architecture/mail-collection.md.

import type { Following } from "./following.js";
import { MAILBOXES } from "./new-mail.js";
import { type PullConnections, pullOf } from "../connections/pull-actions.js";
import type { Pull } from "../connections/pull.js";
import { mailKey } from "../connections/mail-search.js";
import type { DeliveryAnswer } from "../events/deliveries.js";
import type { Event } from "../events/events.js";
import { createLogger } from "../logger.js";

const log = createLogger("mail-collector");

const READ_MS = 30_000;
/** Why a mailbox is not the one a mail came to: it cannot say yet, or it is another. */
const WAITS = "waits";
const ANOTHER = "another";
/** Mail nobody kept by the time it is read. */
const NOT_KEPT = ["spam", "deleted"];

export interface MailCollectorDeps {
  connections: PullConnections;
  /** When its `send` throws, the mail is delivered, read and handed on again. */
  following: Pick<Following, "followed" | "send">;
}

/** The mailboxes being asked for their address now, by connection. */
const asked = new Map<string, Promise<string>>();

/** The mailbox's own address. Mails that come while it is being asked share the answer. */
function addressOf(id: string, pull: Pull): Promise<string> {
  const open = asked.get(id);
  if (open) return open;
  const answer = pull.address(AbortSignal.timeout(READ_MS)).finally(() => void asked.delete(id));
  asked.set(id, answer);
  return answer;
}

/**
 * Collects the mail that `event` names. Taken once Following has it, or when
 * nobody follows the mailbox. A failure throws, and the event is delivered again later.
 */
export async function collectMail(
  { connections, following }: MailCollectorDeps,
  event: Event,
): Promise<DeliveryAnswer> {
  const kind = MAILBOXES.find(({ topic }) => topic === event.topic)?.kind;
  if (!kind) return "rejected";
  const { messageId, emailAddress } = event.data;
  if (typeof messageId !== "string" || typeof emailAddress !== "string" || !emailAddress.trim())
    return "rejected";
  const account = emailAddress.trim().toLowerCase();
  // Routines and event waits get the event itself, so this decides nothing for them.
  if (!(await following.followed(kind, account))) return "taken";
  const notCollected = (reason: string): DeliveryAnswer => {
    log.info("mail not collected", { kind, reason });
    return "rejected";
  };
  const mailboxes = connections
    .all()
    .filter((each) => each.connectionKind === kind && each.state() !== null);
  // The mail waits, and a connection that is made or fixed asks for it again.
  if (mailboxes.length === 0) return "not_yet";
  // Its mailbox was disconnected since, which ended what Rome does with its mail.
  const possible = mailboxes.filter(({ createdAt }) => createdAt <= event.publishedAt);
  if (possible.length === 0) return notCollected("of an earlier connection");
  // The mailbox's own address tells which it is: an account's name may change. All are
  // asked at once, so one that is slow or fails keeps no mail from another.
  const found = await Promise.any(
    possible.map(async (connection) => {
      const pull = await pullOf(connections, connection.id);
      if (!pull) throw WAITS;
      const address = await addressOf(connection.id, pull).catch((error: unknown) => {
        throw connection.state() === "working" ? error : WAITS;
      });
      if (address !== account) throw ANOTHER;
      return { connection, pull };
    }),
  ).catch(({ errors }: AggregateError) => {
    const failure = errors.find((each) => each !== WAITS && each !== ANOTHER);
    if (failure) throw failure;
    return errors.includes(WAITS) ? WAITS : ANOTHER;
  });
  if (found === WAITS) return "not_yet";
  if (found === ANOTHER) return notCollected("of a mailbox that is not connected");
  const { connection, pull } = found;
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
  const { title, summary, url } = item;
  const { from, byYou = false, addressedTo = "other" } = item.hints;
  const labels = [...state, ...item.hints.labels];
  await following.send(kind, [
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
      recordKey: mailKey(connection.id, id),
    },
  ]);
  return "taken";
}
