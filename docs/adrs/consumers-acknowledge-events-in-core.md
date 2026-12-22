# Consumers acknowledge events in a core table, not in the producer's outbox

Status: Accepted
Date: 2026-12-17

## Context

At the time of this decision, Rome's event bus kept nothing on disk. The connector's outbox marked an event published as soon as `system:publish_event` returned, and a routine's fire runs detached from the publish.
Mail collection ran as a routine whose action needed an action worker but did not queue for one. On 2026-12-16 a reconnect backlog of 51 mails, and later one mail during normal traffic, found every worker busy. The one retry also failed, the outbox had moved on, and 16 mails never reached `source_records`.
Collecting mail must not lose an event that reached Rome, whether a worker is free, the provider answers 5xx, or Rome restarts mid-way.

## Decision

Core owns acknowledgments for events that must survive a restart. A consumer registers a named [subscription](../design/events.md) with `Events.subscribe`.
Before routines and waits receive an event, one transaction stores its payload in `events` and adds one `event_deliveries` row per matching subscription. A failed write fails the publish so the producer can try again.
A row stays until the handler answers `taken` or `rejected`. A failure or `not_yet` schedules a retry with exponential backoff and jitter, capped at one hour. The collector reads one message at a time per topic. A failed read releases the slot while the message waits to retry.
Mail uses one subscription per topic, `core:mail:<topic>`. The collector hands the mail to Following, which stores it, before answering `taken`.

## Alternatives

- **Acknowledge per consumer in the producer's outbox.** Rejected because an outbox serves one producer and gives an event up after five failed publishes or a day, while mail must wait as long as its consumer needs. This holds when the Connector app's outbox moves into core ([Act and Watch live in core](act-and-watch-live-in-core.md), rome-os/rome#3552): the outbox still only hands events over, and `event_deliveries` keeps them until each consumer answers.
- **Have the outbox wait until every subscriber has consumed the event.** Rejected because the bus broadcasts: publishing again to repair one consumer fires every routine and `defer` wait on that event again.
- **Make routine fires durable and retry them until they succeed.** Rejected because a user's routine that sends a message would send it twice. Retrying the fire also keeps a routine run and several action executions per mail.
- **Keep a mail-only queue in core.** Rejected because the same storage and answers serve any consumer that must not lose an event, for about the same code.

## Consequences

Routines, `defer` waits and other bus subscribers still get each event once, best effort, as before.
A consumer's handler runs outside any action, so it may queue for an action worker (`whenWorkersBusy: "queue"`). It must be safe to run twice for one event, since a restart mid-way delivers it again.
A row is never given up: one owed for a day is logged as stuck and still tried.
Only events that reached `EventService.publish` are covered. Mail the connector's cursor never read, such as after a Gmail history restart, needs another repair.
