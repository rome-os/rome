# Dream reads mail live

- **Status**: Accepted
- **Date**: 2026-12-21
- **Supersedes**: [Keep mail collection independent of alerts](mail-collection-independent-of-alerts.md)
- **Architecture**: [Pull](../architecture/pull.md)

## Context

Dream read the mail of its window from a store of mail metadata that Rome collected as each mail arrived. Every new kind of source would need its own collector and its own place in that store. Gmail lists only ids, so reading 50 hours of mail live takes one request for each mail, and Gmail limits how many a minute allows.

## Decision

Dream pulls mail live from the connection and keeps no copy. It waits whenever new mail needs the mailbox's limit.

## Alternatives

- **Keep reading the collected metadata.** Rejected because each new source needs a collector, and mail that arrived while a mailbox was not watched is missing.
- **Cache what is read.** Deferred: a dream runs every two days in the background, so the minutes a live read takes cost nobody anything. Content that never changes is already apart from state, so a cache can wrap `read` later without a change to a source or a reader.
- **Read as fast as Gmail allows.** Rejected because a dream would use up the limit, and the alert for a mail that arrives meanwhile would come late.

## Consequences

A busy mailbox makes a dream some minutes longer. While a mailbox is disconnected Dream learns nothing from it, and catches up on at most 14 days once it is back.

Nothing else needs a stored copy of mail, so Rome keeps none, and it reads new mail only for [someone who follows the mailbox](../architecture/mail-collection.md).

Dream's mail follows the mailbox: a deleted mail is gone from it, and an archived one is marked.

Future diffs must respect:

- `read` answers only what never changes. State goes on `list`.
- A reader that nobody waits for goes through `core:pull_read`, so that it gives way.
- Dream reaches a mailbox only through read-only actions. Its agent asks core for a full text itself: an action that did so would leave the text in the execution journal.
