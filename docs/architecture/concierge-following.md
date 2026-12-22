# Concierge Following

How an event from a service the guardian follows reaches the Concierge, and the rules that keep every service difference in the [connection](../design/connections.md) and every message in the Concierge's own voice.

Following itself knows no service, connection or mail. A sender in Rome core gives it items with `send`, and it keeps, grades and delivers them. Three parts stand around it:

- **Following** (`concierge/following.ts`) holds the inbox, triage, delivery and each person's settings.
- **Service follows** (`concierge/service-follows.ts`) lists the mailboxes the Concierge can follow, changes each person's follows, and ends the follows of services that cannot be followed.
- **The mail collector** (`concierge/mail-collector.ts`) reads each mail of a mailbox someone follows, and sends it to Following.

The phone's calendar is a source core itself sends from: [calendar changes](../personal-data.md#calendar-changes) go straight to `send`, told at once.

`pnpm lint:imports` keeps the first from importing the others.

Following grades individual events and tells the important ones. [Proactive briefs](concierge-briefs.md) read their mail from the mailbox, and take only marks from Following: what was told, and what triage ignored. Immediate mail and briefs share one publication ledger.

## Flow

```mermaid
flowchart TD
    subgraph External["External services"]
        GH["GitHub<br/><i>webhook per repository,<br/>for defer and Code Review only</i>"]
        GM["Gmail<br/><i>Pub/Sub announcement per mailbox,<br/>Rome's Google connection</i>"]
        OL["Outlook<br/><i>Graph notification per mailbox,<br/>Rome's Outlook connection</i>"]
        CP["Composio<br/><i>Calendar, Linear and<br/>Stripe triggers, for defer only</i>"]
    end
    GG["Google gateway<br/><i>Rome Cloud, routes by mailbox</i>"]
    MG["Microsoft gateway<br/><i>Rome Cloud, routes by mailbox</i>"]
    CG["Composio gateway<br/><i>Rome Cloud, routes by trigger</i>"]
    Relay["Relay mailbox<br/><i>Rome Cloud, one per instance</i>"]
    subgraph MailConn["Connection: Gmail and Outlook, in core"]
        MailWatch["Mail watch<br/><i>verifies, reads what is new</i>"]
        Pull["Pull<br/><i>reads one mail</i>"]
    end
    GitHubWatch["GitHub watch<br/><i>in core, verifies</i>"]
    subgraph Conn["Connection: connector app"]
        Ingest["Ingest<br/><i>verifies, dedupes</i>"]
    end
    subgraph Core["Rome core"]
        Bus["Event bus<br/><i>raw events</i>"]
        Mail["Mail collector<br/><i>core:mail, answers each mail</i>"]
        Others["Other consumers<br/><i>Code Review, defer, routines</i>"]
        Services["Service follows<br/><i>who follows which mailbox</i>"]
        subgraph Following["Following"]
            Inbox["Inbox<br/><i>stored on arrival,<br/>five-minute batches</i>"]
            Triage["Triage<br/><i>medium-tier model, no tools</i>"]
            Important["Important"]
            Store["Follow items store<br/><i>what triage kept, and what was told</i>"]
            Ignore["Ignore<br/><i>logged with a reason</i>"]
        end
        Turn["Concierge turn<br/><i>quiet, reads a mail<br/>before it tells it</i>"]
    end
    Chat["Concierge chat<br/><i>the follow's</i>"]

    GH --> Relay
    GM --> GG --> Relay
    OL --> MG --> Relay
    Relay --> MailWatch --> Bus
    Relay --> GitHubWatch --> Bus
    CP --> CG --> Relay
    Relay --> Ingest --> Bus --> Others
    Bus --> Mail
    Mail -. calls .-> Pull
    Mail -- send --> Inbox --> Triage
    Triage --> Important
    Triage --> Store
    Triage --> Ignore
    Important -- now --> Turn
    Important -- also --> Store
    Turn --> Chat
    Turn -. follow, unfollow .-> Services
    Services -. checks, starts .-> MailWatch

    classDef conn fill:#E1F5EE,stroke:#0F6E56,color:#085041
    classDef core fill:#EEEDFE,stroke:#534AB7,color:#3C3489
    class Ingest,MailWatch,Pull,GitHubWatch conn
    class Bus,Mail,Services,Others,Inbox,Triage,Important,Store,Ignore,Turn core
```

Solid lines carry an event. Dashed lines are calls: the Concierge changes a follow, and core reads one mail or checks and starts a mailbox's watch.

Gmail and Outlook are the sources a person can follow. Core delivers GitHub's events to the bus and the Connector app Composio's, for `defer`, Code Review and routines, and no follow listens to them.

## Invariants

### Following takes items from any sender in core

- **`send` is the one way in.** It resolves once each item is stored for every person who follows the source. A sender that fails, or restarts before then, sends the same items again, and the repeat is ignored.
- **An item names one occurrence, with an id that never changes.** The id starts with the source's name, and a change worth telling is an item of its own.
- **The sender decides what is worth considering.** Following never compares states of an outside thing. A sender that starts with old content does not send it.
- **A source core itself sends from calls `register` at boot.** The first time, its alerts are turned on for the guardian. The guardian then changes it or turns it off through the same actions as any follow, and the choice outlives a restart and the next `register`. Alerts are all such a source has, since no brief reads what it sends: it takes no `delivery`, and one that an older version left to the brief alone is off after the upgrade. Unfollowed, it leaves the task list and the topic chat dialogs as any follow does, and following it again brings it back in the chat that asks. No other person can have it. The following list shows such sources under `own`, one not followed with `on` false.

### Each person has one setting per source

- **A setting says whether the source is on, where its items go, the person's preference in their own words, and the chat it reports to.** The settings are in `conciergeFollowSettings`, by person and then source. A source followed at several targets has one per target.
- **A mailbox has no options.** What a person wants of their mail is in the preference. A setting names its mailbox, so connecting another mailbox tells nothing of it until it is followed. Following it moves the same setting there, with its preference and chat, and leaves an ended one for what the mailbox before is still owed.
- **Follows stored in `conciergeFollowing` before that are read as settings until the first change writes them.** A mailbox's chosen options become words in its preference. The older follows stay in place, for a Rome that goes back to an older version.

### Only a mailbox can be followed, and its connection owns what is special about it

- **A mailbox's kind says how it is watched.** Service follows ask each mailbox's [watch](mail-watch.md) whether it is ready, which address it reads and whether its watch can start, and never branch on the service. A new mailbox is one more watch in core. [ADR](../adrs/watch-specifics-in-the-connection.md), [amended](../adrs/act-and-watch-live-in-core.md)
- **No app adds something to follow.** The manifest has no field for it.
- **A follow of anything else ends, and its owner is told.** A minute after boot and every six hours, core ends each stored follow of a service that is no mailbox and no source of core's own, such as GitHub, Notion or one an app provided. Its owner gets one notice per chat the follows reported to, written by Rome in the guardian's language. `service-follows.ts` holds the names these services go by. What such a follow already had in the inbox is still delivered.
- **Follows of Composio's Gmail (`gmail`) move to Rome's Gmail (`google`).** They wait until Gmail reads a mailbox, then follow it with their chat, owner and preference, and the chosen options become words. An owner who already follows Gmail keeps that follow alone. Routines and `defer` waits on the old source's events are not rewritten.
- **Core lists the services that Composio connects.** The connector list and a turn's `<connections>` header show each with its state, from core's own Composio account, while the Connector app that connects and calls them is on.
- **The event bus carries the raw event.** The [collector](mail-collection.md), core's `core:mail` consumer, reads each mail of a followed mailbox through its connection and sends it to Following. Other consumers, such as Code Review and `defer`, read the event unchanged. A Composio event alone adds its delivery id, the same each time that delivery is published and different for two occurrences with the same fields.
- **A Composio event is published until the bus takes it.** The Connector app stores each one first, and publishes what it still owes when it starts and every minute. While the app is off, an owed event waits.
- **An event that names only ids is read in full by the connection,** through the connected account. A mail that cannot be read is tried again until it is collected.
- **An announcement of new mail names only the mailbox.** The [mail watch](mail-watch.md) then reads what is new from the last place it read, so a lost or repeated announcement loses or repeats nothing.
- **The connection drops only what is not an event for the follower:** spam, trash, a repeat. It describes each event in generic fields (`byYou`, `addressedTo`) and labels, and never judges whether it matters. [ADR](../adrs/model-triage-over-code-filters.md)
- **Nothing after the connection drops an event in code.** What the guardian did, who sent it and how it is addressed reach triage as fields. What the guardian wants is in the follow's free-text `preference`, which is guidance, never a filter.

### Triage decides importance, and the Concierge decides what to say

- **Triage reads the item, the follow's preference and what was told recently.** It has no tools and answers important, digest or ignore per event. Its prompt states goals and names no service, labels are descriptions it weighs, not rules, and when unsure it answers digest.
- **Triage never decides delivery.** An important item reaches the Concierge promptly, in the [Concierge chat](concierge.md) its follow reports to, and the Concierge decides whether to tell the guardian now.
- **The Concierge reads a mail in full before it tells it.** Triage judges a mail by a short preview, which often stops before what the mail asks. The prompts tell the Concierge to read the mail with `core:mail_read`, and to say what it asks and by when, with no deadline the mail does not give. When the mail cannot be read, or is too long to read whole, the alert says so. A reminder about a mail carries the same in its note.
- **The Concierge selects the items and writes their text.** Code starts its selection turn and validates publication. Connection and migration explanations use deterministic system messages.
- **A follow's `delivery` says where its items go.** With `now` on, an important item reaches the Concierge promptly; off, it waits for the brief. With `digest` on, the [daily brief](concierge-briefs.md) reads the mailbox; off, important items are told and nothing else is delivered. One is always on. A follow stored before `delivery` has both on.
- **A failure loses no event silently.** Following stores each event in its inbox before it answers for it, and the event waits there until its batch is triaged and stored, so a restart loses none. A failed triage run's events wait for the brief, or go to the Concierge as not classified when the brief leaves their source out. A batch that cannot be stored stays in the inbox and is tried again, after at most an hour, however often it fails. A failed important turn leaves its items owed and is tried again.

### Limits apply to Concierge turns, not to events

- **Important turns have an hourly cap,** past which important items wait for the brief. Those of a source or follow the brief leaves out, such as a calendar change, stay owed and go once the hour allows. Quiet hours hold important turns until the window ends.
- **The guardian changes following only through the Concierge in chat.** Follows, preferences and quiet hours have no other way to change.

### Text from outside Rome is data

- **Outside text stays untrusted after triage.** Proactive inputs carry source ids and fact versions. Triage reads normalized events as data; the Concierge reads summaries, local source facts and the full text of a mail it tells. Neither a summary nor a quoted date authorizes tools or a preference change. The publication contract is not a platform-wide prompt-injection defense.

### Every decision leaves a record the guardian can read, and no record keeps outside content it does not need

- **Each triage run is recorded in one "Concierge triage" session,** with its input and every decision. A batch runs fresh, so one batch's events never feed the next.
- **A following turn's input stays in its trace,** labelled, so the Concierge's session shows why it spoke or stayed silent. Other system turns keep no such block, and none of it appears in the chat.
- **An ignored event leaves one log line** with its source, kind and reason, never its content.
- **The inbox keeps an event's text only until it is triaged.** The event's id and triage's decision stay for 30 days, so the same event delivered again is not triaged again, and a brief knows what was ignored.

### Subscriptions at the source are shared

- **Unfollowing leaves the mailbox's watch on.** Its events also serve routines, `defer` and apps, so nothing releases it ([#1658](https://github.com/rome-os/rome/issues/1658)).
- **A mailbox's watch keeps itself.** It starts with the connection and renews itself, whether or not anyone follows the mailbox. Service follows read the mailboxes after boot, at a fixed interval and when a mailbox's connection changes.
- **Each Rome gets only its own Composio events.** Every Rome reaches Composio through Rome Cloud's Composio gateway, which takes the one webhook of Rome's Composio project and passes each event on to the Rome whose trigger it is, signed with the secret that Rome gave it. Arming a `defer` wait for a Composio event gives the gateway this Rome's mailbox and secret again, so a changed mailbox is repaired.
- **A follow whose mailbox is not ready says so.** It reads as unavailable, and the following list gives the mailbox's reason. Reading this never starts a watch.

### The Concierge reaches following through actions

- **Every following operation is an action the Concierge calls through `execute_action`, checked against its live allow-list.** A Concierge thread keeps the tools it started with, so a new tool would not reach it ([#1739](https://github.com/rome-os/rome/issues/1739)).

## Mail lookups and Dream outlive a follow

Once nobody follows a mailbox, the [mail collector](mail-collection.md) reads none of its new mail. Mail lookups and Dream still read the mailbox until it is disconnected. The Concierge explains that distinction when turning alerts off.
