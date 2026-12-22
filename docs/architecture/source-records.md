# Source records

## Collection is independent of alert consent

Every connected Gmail and Outlook mailbox is collected, even when nobody follows it.
Turning alerts off does not stop collection, which mail lookups use. Disconnecting removes that connection's collected records.
The collector stores metadata before handing the same normalized event to Following's [service follows](concierge-following.md).
Following's decisions, including ignore, never decide what the collector retains.
The watch catalog declares collection capability, so Following does not branch on service names.

## Collection acknowledges each mail

The collector uses a durable `core:mail:<topic>` [subscription](../design/events.md) for each mail topic.
Publishing stores the event and its pending deliveries together. The collector stores the metadata, hands the mail to Following, and answers `taken` once both are stored.
It reads one message at a time per topic and waits for a free action worker.
After a failure, the retry delay starts at 30 seconds and doubles with up to 20% jitter, capped at one hour.
The stored retry time survives a restart. Gmail and Outlook run independently.
A disconnected mailbox returns `not_yet` without logging a failure or reading mail.
It follows the same retry schedule. After startup, periodically and after a connection change, one read of the sources restores every subscription: the collector subscribes each connected mailbox again and calls `retryNow()`, then Following does its follows. This makes pending mail eligible immediately.
A handler that is slow to answer is logged, and the next message on that topic waits for it.
Mail the connection drops, such as spam, drafts and another mailbox's, is answered rejected, and so is mail published before the current connection was made: its records went when the earlier connection was disconnected.
The mail event types read from the sources are kept (`mailCollectionTopics`), so mail published after a restart, before the sources are read again, is still taken.

The raw provider event remains available to routines and event waits unchanged.
A mail follow has no routine of its own. One made before is removed at the next follow check.
Repeated mail uses a connection-scoped message key, and Following deduplicates by owner and event.

## Metadata is bounded and full bodies are fresh reads

Each record contains provider identity, connection identity, message and thread identifiers, addressing, labels and timestamps.
Provider text stays untrusted: subject has at most 200 characters, actor name 80 and provider excerpt 300.
Collection never asks a model to summarize mail.
Records have no time expiry. Each connection keeps at most 50,000, deleting the oldest first.

Queries page by occurrence time and record key, with at most 200 records.
Source, time, thread and addressing have indexes. Text search scans only the retained metadata, never message bodies.

A detail read resolves the record's exact connection, never another mailbox.
It reads one fresh message, converts HTML to plain text, marks the body untrusted and limits it to 20,000 characters.
Outlook reads request immutable message IDs, which survive folder moves within the same mailbox.
Moving mail to another mailbox or exporting and reimporting it can change even an immutable ID.
[Microsoft documents the ID lifetime and compatible delta cursors](https://learn.microsoft.com/en-us/graph/outlook-immutable-id).
It neither writes the body to the record nor caches it.
Action execution records retain the record key and caller.
The full tool output may persist in the turn trace. This accepted limit is not a promise that bodies never reach persistent storage.

## Recovery uses provider change cursors

Startup, a connection change and the six-hour check restore watches and repair missed announcements through existing Gmail history and Outlook delta cursors.
This is not a new polling source framework or a mailbox archive import.
A first watch establishes its baseline rather than importing old mail.

## Dream reads mail live

Dream does not read source records. It [pulls](pull.md) the mail of its window from each mailbox.

- It groups mail by thread, or by sender when there is no thread, and reads one mailbox after another.
- New mail can start a scheduled Dream even when no chats occurred. Mail that cannot be read does not.
- A mailbox that cannot be read is skipped and named to the agent, and the rest of the dream goes on.
- Each run records where it starts in each mailbox and how far it read, and what it read counts once the memory agent finishes. The next dream starts where the last one that counted stopped, or where the first try started, at most 14 days back.
- After an error, or a call that read nothing, it waits 15 seconds, then longer up to four minutes. After the last wait it skips the mailbox. It skips at once when the service answers that the request itself is wrong or not allowed.

Its cadence remains every two days.
Its only builtin tool is Read. Memory writes use its scoped memory actions.
It reads existing Rome account chats and personal data through their existing readers.
It does not read WhatsApp, LinkedIn or signed-in Telegram personal-account chats.
