---
status: draft
---

# Events

## Purpose

Events carries word that something happened from the part of Rome that saw it to every part that wants it. It keeps each event until each subscriber that must not miss it has handled it, and hands it at once to those that may miss it.

## Concepts

**How does a part of Rome say that something happened?** It **publishes** an **event** on a **topic**, such as `provider:event:google.gmail_new_message`. The event carries its **data**, a JSON object, and the name of its **publisher**. When the publisher may publish one happening more than once, as when Gmail delivers one mail twice, it gives the event an **event id**. A second publish with the same id on the same topic within eight days is a **repeat**, and reaches nobody.

**Which events must be handled in order?** Events that share an **ordering key** on one topic, such as the mail of one mailbox, are handled one at a time, in the order they were published. Events with different keys, or with none, have no order between them.

**How does a part get every event, even across restarts?** It makes a **subscription** on one topic, under a **subscription name** that is unique in Rome. From then on each event of the topic is **owed** to the subscription. The part **attaches** a **handler**, which gets each owed event and gives an **answer**: **taken** (done with it), **rejected** (it can never be taken), or **not yet** (give it again later). An owed event waits while no handler is attached, also while Rome is stopped.

**How does a part get events when missing one is fine?** It **listens** on a topic. Its **listener** is called once with each event published while it listens, and nothing is kept for it. Case: a routine that fires on a received mail listens, because firing it twice could send a message twice.

| Word | What it is |
| --- | --- |
| Topic | One kind of happening, named by a string such as `provider:event:google.gmail_new_message`. |
| Event | One happening on a topic, with its data, its publisher, the time it was published, and its event id and ordering key when it has them. |
| Data | What an event carries: a JSON object. Data over 256 KB is owed to no subscription. |
| Publisher | Who published an event, by name: an app, or a part of Rome. Events records it and does not check it. |
| Event id | The publisher's name for one happening, the same each time it publishes that happening again, such as a mailbox and a message id. An event published without one is new each time, and Events names it. |
| Repeat | A publish with the id of an event published on the topic less than eight days before. It keeps nothing new and reaches nobody. |
| Ordering key | A name for a group of events on one topic that are handled in the order published, such as one mailbox. It is not tied to the publisher. |
| Subscription | A kept place on one topic where each event published after it was made waits until a handler takes or rejects it. Only Rome itself makes one; apps listen. |
| Subscription name | The name that finds a subscription again after a restart. |
| Handler | The function that gets a subscription's owed events and answers each one. A subscription has at most one at a time, and may have none. |
| Answer | What a handler says about one event: taken, rejected, or not yet. |
| Owed | Kept for a subscription and not yet taken or rejected. |
| Listener | A function called with each event of one topic published while it listens. |

## Constraints

- **Events never drops an owed event.** It is owed until a handler takes or rejects it, however long that takes. Case: mail owed while a Gmail connection is broken for a week is still owed when it is reconnected. Not yet true: W16c makes it true for mail.
- **One happening is one event, for eight days.** A publish with the id of an event published on the topic less than eight days before keeps nothing new and reaches nobody. Eight days after that event was published, the same id is a new event. Not yet true: W16b makes it true.
- **Events of one ordering key reach a subscription one at a time, in the order published.** A later event of the key waits while an earlier one is owed, and while a detached handler is still working on one. Not yet true: W16c makes it true for mail.
- **A publish that is rolled back reaches nobody.** Nothing of it is kept, and no handler or listener sees it. Not yet true: W16b makes it true.
- **A listener gets an event at most once, and only if it was listening when the event was published.** Not yet true: W16b makes it true.

## Behavior at the edges

1. **`publish` keeps an event on its topic and answers whether it was new or a repeat. Trying again with the same event id within eight days of its first publish is always safe; a repeat does not extend the eight days.** Not yet true: W16b makes it true.
   - Data is kept as JSON writes it: a date becomes its string and an undefined field is left out.
   - Data that is not a JSON object, an event id, ordering key or publisher that is empty or over 200 characters, or a topic or key with control characters, is refused with an error, and nothing is kept.
   - Data over 256 KB reaches listeners but is owed to no subscription, as the mail store skipped large mail before; a warning names the topic, the event id and each subscription skipped.
   - A publish is all or nothing. If a write fails partway, `publish` throws and keeps nothing: no event, nothing owed, no listener called. Inside a caller's transaction only the publish's own part is undone, so a caller that catches the error and commits keeps nothing of it, and trying again is not taken for a repeat.
   - Inside the caller's transaction, the event is kept exactly when the transaction commits, and nothing reaches a handler or a listener before then. A refusal aborts the transaction unless the caller catches it.
   - An app publishes through the app SDK's `EventPublisher`, which takes the same optional event id and ordering key. An app that leaves them out publishes events that are each new and in no order. The Connector app, which ships with Rome, sets them on mail: the event id is the mailbox and message id, hashed when that is over 200 characters, as some Outlook ids are; mail with no mailbox or no message id uses the id the Connector gave that webhook delivery. The ordering key is the mailbox. Not yet true: W16c makes it true.
   - A repeat keeps nothing new and reaches nobody: no subscription and no listener.
   - The same event id published more than eight days after the first is a new event. Listeners get it and every subscription owes it, also one that still owes the first: each keeps its own data and its own place in line.

2. **`subscribe` makes the named subscription on a topic, or finds it again.** Not yet true: W16c makes it true for mail.
   - It owes each event published after its first call in this run, and whatever it was still owed when Rome last stopped. An event published in this run before that first call is not owed to it. Calling it again changes nothing it owes.
   - To miss nothing, a part makes its subscription when Rome boots, before anything publishes.
   - The same name on the same topic gives the same subscription. A name already used on another topic in this run is refused, whether or not it owes anything.
   - Case: a part whose handler can only run once Rome's connections are loaded makes its subscription when Rome boots, and so misses no event published in between.

3. **Attaching a handler gives it the subscription's owed events, from then on.** Not yet true: W16c makes it true for mail.
   - Not yet, or a thrown error, gives the event again after 30 seconds, doubling each time up to an hour. Each wait varies by a fifth either way, and is never above an hour, so events that failed together are not all tried again at once. A thrown error is logged; not yet is not.
   - A rejected event is logged and owed no more.
   - At most ten events of one subscription are with its handler at once.
   - A second handler while one is attached is refused.
   - A handler still running after 15 minutes is logged once. An event owed for over a day is logged once per run, when it is next tried. Partly checked: no test covers either log.
   - Each time an event is given again, after a restart too, it carries the same event id, so a handler can tell a redelivery by it. An event published without one is given an id by Events when it is kept. The event id names the happening, not the publish: a handler that has done the work for an id may skip it again, even when the id comes back after eight days as a new event.
   - Requires: the handler is safe to run twice for one event, since Rome may stop after the handler finished and before its answer was kept.

4. **`retryNow` gives the subscription's owed events again at once, without waiting out the delay.** It works with no handler attached too: the events go as soon as one is. An event whose handler is running when it is called, and that answers not yet, is given again at once. Case: mail owed while a Gmail connection was broken goes again as soon as the connection is fixed, not up to an hour later. Not yet true: W16c makes it true for mail.

5. **Detaching a handler stops giving it events and keeps what the subscription owes.** An answer the handler gives afterwards changes nothing. Its ordering key stays blocked until that call ends, so a handler attached meanwhile gets the event only then, before any later event of the key. Not yet true: W16c makes it true for mail.

6. **`listen` calls a listener with each event of one topic, until the listener is removed.** Not yet true: W16b makes it true.
   - The listener is called after the event is committed, in the order events were published. Events does not wait for one call to end before the next.
   - An event not yet handed on when Rome stops never reaches it.
   - A listener that fails is logged, and harms neither the publisher nor any other listener.
   - A listener may be called before any subscription has taken the event. Case: a routine on a received mail cannot count on the mail being stored yet.

7. **`stop` stops handing events on, and ends once every running handler has answered and its answer is kept, or after 30 seconds.** An answer that comes later is not kept, so that event is given again after a restart. No listener is called after `stop`. Partly checked: no test covers the 30 seconds. Not yet true: W16b makes it true.

## What it uses

It uses no other part of Rome.

## Design decisions

### Chosen

- **`publish` is synchronous and joins the caller's transaction.** better-sqlite3 runs a transaction without waiting, so only a synchronous call can join one. This is for Watch once it moves into core: a reader can then save where it read up to and publish what it read in one step, and never publish twice or lose an event between the two. No caller joins a transaction yet.
- **Each event is kept once, and what each subscription owes is kept apart.** Table `events` holds one row per event, with its data while a subscription owes it; table `event_deliveries` holds one small row per subscription and event it still owes, with no copy of the data. Pub/Sub keeps a message once per topic and its acknowledgements per subscription in the same way. The event row is also what catches a repeat: it is kept eight days, and longer while a subscription owes it. Its data is kept only while a subscription owes the event: a publish that no subscription owes keeps `{}`, and the last taken or rejected answer clears it in the same write. Listeners get the data from memory. Its sequence number names one publish, so a rolled-back publish and a committed retry with the same id are told apart. SQLite can give a rolled-back publish's number to the next publish, so listeners are told only after the outermost transaction ends, only about the last publish of each number in it, and only if that publish's row exists. Subscriptions are not stored; code makes them at boot.
- **A subscription answers each event, and taken or rejected deletes the subscription's owed row for it**; not yet keeps the row for a later try, and the event itself stays. This is as in Pub/Sub and SQS FIFO. An offset, as Kafka keeps, says only that everything before a point is done, so one mailbox's stuck mail would hold up every mailbox behind it.
- **Events lives inside Rome, not in a separate broker.** Rome is one process on SQLite, and only a write in the same database can join the caller's transaction.
- **Making a subscription and attaching its handler are two steps.** A subscriber whose work must wait makes its subscription at boot and misses nothing.
- **`subscribe` and `listen` are two calls, not one call with an option.** They differ in whether Events keeps anything, and an option would allow combinations that mean nothing.
- **The publisher sets the event id and the ordering key.** Only the publisher knows which deliveries are one happening and which happenings must stay in order. Pub/Sub, Kafka and SQS FIFO take the ordering key from the publisher too.
- **One topic per subscription.** Each topic keeps its own order and its own owed events.
- **Rejected is its own answer**, so that Events, not every handler, logs what can never be taken.
- **Repeats are caught for eight days, when published.** GitHub, Gmail and Outlook may deliver one happening again for up to seven days. SQS FIFO catches repeats for five minutes, and Pub/Sub and Kafka not at publish.
- **The publisher is a name per event, with no owner of a topic.** An owner taken from a topic prefix would rename the topics that apps and saved routines use today. An owner set by the first publish could be taken by whoever publishes first, for good.
- **The fixed numbers stay in the code** (8 days, 30 seconds doubling to an hour and varied by a fifth either way, 10 at once, 200 characters, 256 KB, 30 seconds for `stop`) until a caller needs another value.
- **Only what has a caller.** Typed topics with data schemas, a declare step, and reading or deleting subscriptions come back with their first caller. Typed topics come back when core publishes mail itself.

### Decided against

- **Dropping an owed event after some days, as Pub/Sub and SQS do.** Mail held back by a broken connection or by Rome being switched off would be lost.
- **Offsets and seeking, as in Kafka.** No part of Rome replays a topic from a point, and an offset cannot let one ordering key wait while others go on.
- **A copy of the data for each subscription.** It saves nothing to read, and a topic with several subscriptions would keep its data several times.
- **Filters on data.** A subscription that skips some events of its topic would need its own order and its own owed events, so it would be a second subscription in disguise.
- **A history of published events.** No part of Rome reads one. An event's data is kept only while a subscription owes it. Its id, topic and time are kept eight days after it was published, or longer while it is owed, to catch repeats, and then deleted.
- **A dead-letter topic.** A handler that can never take an event rejects it. A handler that keeps failing has a bug, which the log shows.
- **A delay chosen by the handler.** One schedule, plus `retryNow` when the subscriber knows its wait is over, serves every subscriber.

### Accepted limits

- **A handler may get one event twice**, when Rome stops after the handler finished and before its answer was kept.
- **A listener misses events published while Rome restarts or while it is not listening.**
- **One event a handler keeps failing on holds back every later event of its ordering key** until the handler is fixed.
- **An event that waits behind its ordering key is not logged as owed for over a day**, because it is not tried.
- **Two publishers that use the same ordering key on one topic are ordered together**, and one's stuck event holds back the other's.
- **Any app can publish on any topic under any publisher name**, as before Events. So an app that publishes a real mail's event id first keeps the real mail from every subscription for eight days. Accepted until Watch moves into core (#3552): then only core publishes `provider:event:*` topics, and apps are refused on them.
- **A topic with no subscription and an event with no id still cost an event row each, for eight days.**
- **Mail on a topic that core does not know at boot is lost until the topic is learned.** Core subscribes at boot to the Connector's mail topics and to those it saw before; a new mail topic from another app is subscribed when the mail reader learns it, as before Events.
- **A subscription left behind by removed code keeps owing events** until code that reads and deletes subscriptions has a caller.
- **Some mail may come twice in the first eight days after the upgrade.** Before it, nothing remembered mail that was already stored, and some mail ids change to the form set by the Connector app (see `publish`). A redelivery of such a mail is kept as new.
- **After a restart, a subscription name used on another topic is refused only while it still owes events there**, since subscriptions are not stored.
- **At the upgrade, mail owed to the one old `core:mail` consumer moves to the subscription of its topic, `core:mail:<topic>`**, and its ordering key becomes the mailbox, the key new mail gets. So mail owed while a connection is broken across the upgrade is still owed after it, and new mail of its mailbox waits behind it.
- **The upgrade is one way.** Rolling back to an older Rome after it without restoring the database is not supported; mail owed then may be collected twice or not at all.
