# Mail collection

How a new mail of a connected Gmail or Outlook mailbox reaches [Following](concierge-following.md). Rome stores no copy of it.

## Mail is read only for someone who follows it

The collector first asks Following whether anyone follows the mailbox. When nobody does, it takes the event and reads nothing.

The [mail watch](mail-watch.md) also announces a mailbox that only a routine or an event wait listens to, and those need no follow. Mail lookups and Dream read the mailbox themselves, followed or not ([Pull](pull.md)).

Following is asked when the collector takes the event, not when the mail arrived. Starting to follow a mailbox fetches no older mail, but an event that still waited then is read.

## Collection acknowledges each mail

The collector uses a durable `core:mail:<topic>` [subscription](../design/events.md) for each topic of the [mail watch](mail-watch.md).
It [reads](pull.md) each mail through the connection whose mailbox has the address the event names, so a label is the one the mail has when it is read.
Publishing stores the event and its pending deliveries together. The collector hands the mail to Following, and answers `taken` once Following has stored it for everyone who follows the mailbox.
It reads one message at a time per topic.
After a failure, the retry delay starts at 30 seconds and doubles with up to 20% jitter, capped at one hour.
The stored retry time survives a restart. Gmail and Outlook run independently.
A mailbox that is disconnected or needs reconnecting returns `not_yet` without logging a failure or reading mail, and holds up no other mailbox.
It follows the same retry schedule. A connection that is made or fixed calls `retryNow()`, which makes pending mail eligible immediately.
A handler that is slow to answer is logged, and the next message on that topic waits for it.
Mail that is spam, deleted or gone by the time it is read is answered rejected, and so is mail of a mailbox that is disconnected while another of the service is connected, and mail published before the current connection was made: disconnecting the earlier one ended what Rome does with its mail.

The raw provider event remains available to routines and event waits unchanged.
A mail follow has no routine of its own. One made before is removed at the next follow check.
Repeated mail uses a connection-scoped message key, and Following deduplicates by owner and event.

Collection never asks a model to summarize mail. Following names a mail by its record key, which `core:mail_read` takes to read that mail in full.

## Going back to an earlier version

Earlier versions stored the sender, subject and preview of each mail in a `source_records` table, which the upgrade drops. On a database without it, an earlier version fails each new mail before it reaches Following, so mail alerts stop, and it cannot disconnect Gmail or Outlook. To go back, restore the database from before the upgrade, as Rome Cloud does when an upgrade fails.

## Recovery reads from the last place

The [mail watch](mail-watch.md) checks when someone begins to listen to a mailbox and every six hours, also when a check fell due while Rome was off, and reads what no announcement told of.
This is not a new polling source framework or a mailbox archive import.
A first watch establishes its baseline rather than importing old mail.

## Dream reads mail live

Dream [pulls](pull.md) the mail of its window from each mailbox.

- It groups mail by thread, or by sender when there is no thread, and reads one mailbox after another.
- New mail can start a scheduled Dream even when no chats occurred. Mail that cannot be read does not.
- A mailbox that cannot be read is skipped and named to the agent, and the rest of the dream goes on.
- Each run records where it starts in each mailbox and how far it read, and what it read counts once the memory agent finishes. The next dream starts where the last one that counted stopped, or where the first try started, even a skipped one, at most 14 days back.
- After an error, or a call that read nothing, it waits 15 seconds, then longer up to four minutes. After the last wait it skips the mailbox. It skips at once when the service answers that the request itself is wrong or not allowed.

Its cadence remains every two days.
Its only builtin tool is Read. Memory writes use its scoped memory actions.
It reads existing Rome account chats and personal data through their existing readers.
It does not read WhatsApp, LinkedIn or signed-in Telegram personal-account chats.
