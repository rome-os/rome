// Brings new mail to Following: takes each new mail's event and, when someone
// follows the mailbox, reads the mail through its connection and hands it on.
// Keeps no copy of it. Contract: docs/architecture/mail-collection.md.

import type { Following } from "./following.js";
import { MAILBOXES } from "./new-mail.js";
import type { HeldConnections } from "../connections/connection-layer/connections.js";
import { sameAccount } from "../connections/connection-layer/following.js";
import { type PullConnections, pullOf } from "../connections/pull-actions.js";
import { mailKey } from "../connections/mail-search.js";
import type { DeliveryAnswer } from "../events/deliveries.js";
import type { Event } from "../events/events.js";
import { createLogger } from "../logger.js";

const log = createLogger("mail-collector");

const READ_MS = 30_000;
/** Mail nobody kept by the time it is read. */
const NOT_KEPT = ["spam", "deleted"];

export interface MailCollectorDeps {
  connections: PullConnections;
  /** The accounts those connections reach, named as an event names them. */
  held: Pick<HeldConnections, "all">;
  /** When its `send` throws, the mail is delivered, read and handed on again. */
  following: Pick<Following, "followed" | "send">;
}

/**
 * Collects the mail that `event` names. Taken once Following has it, or when
 * nobody follows the mailbox. A failure throws, and the event is delivered again later.
 */
export async function collectMail(
  { connections, held, following }: MailCollectorDeps,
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
  const mailboxes = held.all().filter((each) => each.kind === kind);
  // The mail waits, and a connection that is made or fixed asks for it again.
  if (mailboxes.length === 0) return "not_yet";
  const named = event.data.account;
  const isNamed = (its: { account: string }) =>
    typeof named === "string" && sameAccount(its.account, named);
  // An account is named by what its sign-in says, which a reconnect may change and two
  // may share. So the mailbox's own address tells, the named one asked first. The only
  // mailbox need not be asked when its account goes by that address.
  const sure = mailboxes.length === 1 && sameAccount(mailboxes[0]!.account, account);
  const reached = [
    ...mailboxes.filter(isNamed),
    ...mailboxes.filter((its) => !isNamed(its)),
  ].flatMap(({ connectionId }) => connections.all().find(({ id }) => id === connectionId) ?? []);
  // Its mailbox was disconnected since, which ended what Rome does with its mail.
  const possible = reached.filter(({ createdAt }) => createdAt <= event.publishedAt);
  if (possible.length === 0) return notCollected("of an earlier connection");
  let connection, pull;
  let waits = false;
  const failures: unknown[] = [];
  for (const each of possible) {
    const its = await pullOf(connections, each.id);
    if (!its) {
      waits = true;
      continue;
    }
    try {
      if (!sure && (await its.address(AbortSignal.timeout(READ_MS))) !== account) continue;
    } catch (error) {
      // One that cannot say its address does not keep the mail from another that can.
      if (each.state() === "working") failures.push(error);
      else waits = true;
      continue;
    }
    connection = each;
    pull = its;
    break;
  }
  if (!connection || !pull) {
    if (failures.length > 0) throw failures[0];
    return waits ? "not_yet" : notCollected("of a mailbox that is not connected");
  }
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
