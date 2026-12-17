# Source records

## Collection is independent of alert consent

Every connected Gmail and Outlook mailbox is collected, even when nobody follows it.
Turning alerts off does not stop collection for learning. Disconnecting removes that connection's collected records.
The collector stores metadata before handing the same normalized event to Following.
Following's decisions, including ignore, never decide what the collector retains.
The watch catalog declares collection capability, so Following does not branch on service names.

## Collection acknowledges each mail

The collector is core's `core:mail` consumer of [acknowledged event deliveries](../adrs/consumers-acknowledge-events-in-core.md), not a routine.
Publishing a mail event stores it for `core:mail` before the bus hands it to anyone else, and it stays stored until `core:mail` answers.
`core:mail` answers taken only once the metadata is stored, and only then hands the mail to Following.
It reads one mail of a mailbox at a time, and the connection's read waits for a free action worker rather than failing.
A failure is tried again after 30 seconds, doubling to an hour, also after a restart.
A mailbox that is not connected, or must be reconnected, holds its mail without logging a failure. It is asked again after the same doubling wait, up to an hour, and at once after a connection change (Events' `retryNow`). Not yet true: W16c makes it true; today it is asked every 30 minutes. While it is not connected, nothing is read.
A handler that is slow to answer is logged, and its mailbox's next mail waits for it.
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

## Dream learns without owning ingestion

Dream pages all mail metadata in its window, ignored and unfollowed mail included.
It groups records by connection and thread, or sender when no thread exists.
New mail can start a scheduled Dream even when no chats occurred.
Its cadence remains every two days.
Its only builtin tool is Read. Memory writes use its scoped memory actions.
It reads existing Rome account chats and personal data through their existing readers.
It does not read WhatsApp, LinkedIn or signed-in Telegram personal-account chats.
