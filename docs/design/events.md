---
status: draft
---

# Events

## Purpose

Events carries word that something happened from the part of Rome that saw it to every part that wants it. It keeps each event until each subscriber that must not miss it has handled it, and hands it at once to those that may miss it.

## Concepts

**How does a part of Rome say that something happened?** It **publishes** an **event** on a **topic**, such as `provider:event:gmail.new_message`. The event carries its **data**, a JSON object, and the name of its **publisher**. When the publisher may publish one happening more than once, as when Gmail delivers one mail twice, it gives the event an **event id**. A second publish with the same id on the same topic within eight days is a **repeat**, and reaches nobody.

**Can a failed event delay another?** Each event retries independently. Each mail topic has one active read. When a read fails, the next due message can run while the failed one waits to retry.

**How does a part get every event, even across restarts?** It makes a **subscription** on one topic, under a **subscription name** that is unique in Rome. From then on each event of the topic is **owed** to the subscription. The part **attaches** a **handler**, which gets each owed event and gives an **answer**: **taken** (done with it), **rejected** (it can never be taken), or **not yet** (give it again later). An owed event waits while no handler is attached, also while Rome is stopped.

**How does a part get events when missing one is fine?** It **listens** on a topic. Its **listener** is called once with each event published while it listens, and nothing is kept for it. Case: a routine that fires on a received mail listens, because firing it twice could send a message twice. So a routine runs at most once for an event. The Concierge must miss no mail of a mailbox that someone follows, so it has a subscription, the only one in Rome (`lint/owed-events.ts`).

**Who asks an outside service to send its events?** Not Events, which knows no service. A part that wants a service's event [listens to its source](connections.md#concepts) through Connections, which subscribes at the service meanwhile and publishes here. The Concierge does so too, beside its subscription here. Only an event that no service of Rome's has, such as an app's own, is listened to on its topic alone.

| Word | What it is |
| --- | --- |
| Topic | One kind of happening, named by a string such as `provider:event:gmail.new_message`. |
| Event | One happening on a topic, with its data, its publisher, the time it was published, and its event id when it has one. |
| Data | What an event carries: a JSON object. Data over 256 KB is owed to no subscription. |
| Publisher | Who published an event, by name: an app, or a part of Rome. Events records it and does not check it. |
| Event id | The publisher's name for one happening, the same each time it publishes that happening again, such as a mailbox and a message id. An event published without one is new each time, and Events names it. |
| Repeat | A publish with the id of an event published on the topic less than eight days before. It keeps nothing new and reaches nobody. |
| Subscription | A kept place on one topic where each event published after it was made waits until a handler takes or rejects it. Only Rome itself makes one; apps listen. |
| Subscription name | The name that finds a subscription again after a restart. |
| Handler | The function that gets a subscription's owed events and answers each one. A subscription has at most one at a time, and may have none. |
| Answer | What a handler says about one event: taken, rejected, or not yet. |
| Owed | Kept for a subscription and not yet taken or rejected. |
| Listener | A function called with each event of one topic published while it listens. |

## Constraints

- **Events never drops an owed event.** It is owed until a handler takes or rejects it, however long that takes. Case: mail owed while a Gmail connection is broken for a week is still owed when it is reconnected.
- **One happening is one event, for eight days.** A publish with the id of an event published on the topic less than eight days before keeps nothing new and reaches nobody. Eight days after that event was published, the same id is a new event.
- **The sequence number records publication order.** A subscription can finish events in any order.
- **A publish that is rolled back reaches nobody.** Nothing of it is kept, and no handler or listener sees it.
- **A listener gets an event at most once, and only if it was listening when the event was published.**

## Behavior at the edges

1. **`publish` keeps an event on its topic and answers whether it was new or a repeat. Trying again with the same event id within eight days of its first publish is always safe; a repeat does not extend the eight days.**
   - Data is kept as JSON writes it: a date becomes its string and an undefined field is left out.
   - Events refuses the publish and keeps nothing if data is not a JSON object, the topic contains control characters, the event id is outside 1–4,096 characters, or the publisher is outside 1–200 characters.
   - Data over 256 KB reaches listeners but is owed to no subscription, as the mail store skipped large mail before; a warning names the topic, the sequence number and each subscription skipped.
   - A publish is all or nothing. If a write fails partway, `publish` throws and keeps nothing: no event, nothing owed, no listener called. Inside a caller's transaction only the publish's own part is undone, so a caller that catches the error and commits keeps nothing of it, and trying again is not taken for a repeat.
   - Inside the caller's transaction, the event is kept exactly when the transaction commits, and nothing reaches a handler or a listener before then. A refusal aborts the transaction unless the caller catches it.
   - Apps can supply an event id through the SDK's `EventPublisher`. Without one each publish creates a new event.
   - The Connector passes the outbox id unchanged on every attempt: Composio's event id or, in its absence, a webhook id. [Connections](connections.md) combines the service, the account and the service's own id, such as [GitHub's delivery id](../architecture/github-watch.md) or a [mail's id](../architecture/mail-watch.md). The account can be an email address, so it stays in the event id after the data is cleared.
   - A repeat keeps nothing new and reaches nobody: no subscription and no listener.
   - The same event id published more than eight days after the first is a new event. Listeners get it and every subscription owes it, also one that still owes the first: each keeps its own data.

2. **`subscribe` makes the named subscription on a topic, or finds it again.**
   - It owes each event published after its first call in this run, and whatever it was still owed when Rome last stopped. An event published in this run before that first call is not owed to it. Calling it again changes nothing it owes.
   - To miss nothing, a part makes its subscription when Rome boots, before anything publishes.
   - The same name on the same topic gives the same subscription. A name already used on another topic in this run is refused, whether or not it owes anything.
   - Case: a part whose handler can only run once Rome's connections are loaded makes its subscription when Rome boots, and so misses no event published in between.

3. **Attaching a handler gives it the subscription's owed events, from then on.**
   - Not yet, or a thrown error, gives the event again after 30 seconds, doubling each time up to an hour. Each wait varies by a fifth either way, and is never above an hour, so events that failed together are not all tried again at once. A thrown error is logged; not yet is not.
   - A rejected event is logged and owed no more.
   - By default a subscription runs up to ten calls at once. A handler attached with `{ serial: true }` runs one call at a time. Either way, Events reads only as many due rows as it can start.
   - A second handler while one is attached is refused.
   - A handler still running after 15 minutes is logged once. An event owed for over a day is logged once per run, when it is next tried. Partly checked. No test covers the 15-minute warning.
   - Each time an event is given again, after a restart too, it carries the same event id, so a handler can tell a redelivery by it. An event published without one is given an id by Events when it is kept. The event id names the happening, not the publish: a handler that has done the work for an id may skip it again, even when the id comes back after eight days as a new event.
   - Requires: the handler is safe to run twice for one event, since Rome may stop after the handler finished and before its answer was kept.

4. **`retryNow` gives the subscription's owed events again at once, without waiting out the delay.** It works with no handler attached too: the events go as soon as one is. An event whose handler is running when it is called, and that answers not yet, is given again at once. Case: mail owed while a Gmail connection was broken goes again as soon as the connection is fixed, not up to an hour later.

5. **Detaching a handler stops giving it events and keeps what the subscription owes.** An answer the handler gives afterwards changes nothing.

6. **`listen` calls a listener with each event of one topic, until the listener is removed.**
   - The listener is called after the event is committed, in the order events were published. Events does not wait for one call to end before the next.
   - An event not yet handed on when Rome stops never reaches it.
   - A listener that fails is logged, and harms neither the publisher nor any other listener.
   - A listener may be called before any subscription has taken the event. Case: a routine on a received mail cannot count on the mail being stored yet.

7. **`stop` stops handing events on, and ends once every running handler has answered and its answer is kept, or after 30 seconds.** An answer that comes later is not kept, so that event is given again after a restart. No listener is called after `stop`. New publishes then throw before recording an event id, so producers can retry after restart.

## What it uses

It uses no other part of Rome.

## Design decisions

### Chosen

- **`publish` is synchronous and joins the caller's transaction.** better-sqlite3 runs a transaction without waiting, so only a synchronous call can join one. Connections joins one: it saves how far it has followed a service and publishes what it learned in one step, so it never publishes twice or loses an event between the two.
- **Each event is kept once, and what each subscription owes is kept apart.** Table `events` holds one row per event, with its data while a subscription owes it; table `event_deliveries` holds one small row per subscription and event it still owes, with no copy of the data. Pub/Sub keeps a message once per topic and its acknowledgements per subscription in the same way. The event row is also what catches a repeat: it is kept eight days, and longer while a subscription owes it. Its data is kept only while a subscription owes the event: a publish that no subscription owes keeps `{}`, and the last taken or rejected answer clears it in the same write. Listeners get the data from memory. Its sequence number names one publish, so a rolled-back publish and a committed retry with the same id are told apart. SQLite can give a rolled-back publish's number to the next publish, so listeners are told only after the outermost transaction ends, only about the last publish of each number in it, and only if that publish's row exists. Subscriptions are not stored; code makes them at boot.
- **A subscription answers each event, and taken or rejected deletes the subscription's owed row for it**; not yet keeps the row for a later try, and the event itself stays. This is as in Pub/Sub and SQS FIFO. An offset, as Kafka keeps, says only that everything before a point is done, so one mailbox's stuck mail would hold up every mailbox behind it.
- **Events lives inside Rome, not in a separate broker.** Rome is one process on SQLite, and only a write in the same database can join the caller's transaction.
- **Making a subscription and attaching its handler are two steps.** A subscriber whose work must wait makes its subscription at boot and misses nothing.
- **`subscribe` and `listen` are two calls, not one call with an option.** They differ in whether Events keeps anything, and an option would allow combinations that mean nothing.
- **The publisher can identify a repeat.** For mail, the same message in different mailboxes represents separate events.
- **One topic per subscription.** Each subscription tracks its own pending events.
- **Rejected is its own answer**, so that Events, not every handler, logs what can never be taken.
- **Repeats are caught for eight days, when published.** GitHub, Gmail and Outlook may deliver one happening again for up to seven days. SQS FIFO catches repeats for five minutes, and Pub/Sub and Kafka not at publish.
- **The publisher is a name per event, with no owner of a topic.** An owner taken from a topic prefix would rename the topics that apps and saved routines use today. An owner set by the first publish could be taken by whoever publishes first, for good.
- **The fixed numbers stay in the code** (8 days, 30 seconds doubling to an hour and varied by a fifth either way, 10 at once, 4,096 characters per event id, 200 per publisher, 256 KB, 30 seconds for `stop`) until a caller needs another value.
- **Only what has a caller.** Typed topics with data schemas, a declare step, and reading or deleting subscriptions come back with their first caller.

### Decided against

- **Dropping an owed event after some days, as Pub/Sub and SQS do.** Mail held back by a broken connection or by Rome being switched off would be lost.
- **Offsets and seeking, as in Kafka.** No part of Rome replays a topic from a point, and an offset cannot let one event wait while others go on.
- **A copy of the data for each subscription.** It saves nothing to read, and a topic with several subscriptions would keep its data several times.
- **Filters on data.** A subscription that skips some events of its topic would need its own order and its own owed events, so it would be a second subscription in disguise.
- **A history of published events.** No part of Rome reads one. An event's data is kept only while a subscription owes it. Its id, topic and time are kept eight days after it was published, or longer while it is owed, to catch repeats, and then deleted.
- **A dead-letter topic.** A handler that can never take an event rejects it. A handler that keeps failing has a bug, which the log shows.
- **A delay chosen by the handler.** One schedule, plus `retryNow` when the subscriber knows its wait is over, serves every subscriber.

### Accepted limits

- **A handler may get one event twice**, when Rome stops after the handler finished and before its answer was kept.
- **A listener misses events published while Rome restarts or while it is not listening.**
- **Mail serializes reads per topic.** Gmail and Outlook have separate topics, so a slow Gmail read lets Outlook run. Two mailboxes of one service share the same slot. A mailbox that cannot be read pauses its own mail on that topic for 20 seconds or until a connection change.
- **Any app can publish on any topic under any publisher name**, as before Events. So an app that publishes a real mail's event id first keeps the real mail from every subscription for eight days. Accepted until all of Watch lives in core (#3552): then only core publishes `provider:event:*` topics, and apps are refused on them.
- **A topic with no subscription and an event with no id still cost an event row each, for eight days.**
- **A subscription left behind by removed code keeps owing events** until code that reads and deletes subscriptions has a caller.
- **Some mail may come twice in the first eight days after the upgrade.** Before it, nothing remembered mail that was already stored, and some mail ids change to the form set by the Connector app (see `publish`). A redelivery of such a mail is kept as new.
- **After a restart, a subscription name used on another topic is refused only while it still owes events there**, since subscriptions are not stored.
- **At upgrade, pending mail moves from `core:mail` to `core:mail:<topic>`.** Each message keeps its payload, attempt count and retry time. A fresh random id replaces the old id that included the mailbox address.
- **The upgrade is one way.** Rolling back to an older Rome after it without restoring the database is not supported; mail owed then may be collected twice or not at all.
