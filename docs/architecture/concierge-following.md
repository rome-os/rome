# Concierge Following

How an event from a service the guardian follows reaches the Concierge, and the rules that keep every service difference in the [connection](../design/connections.md) and every message in the Concierge's own voice.

Following itself knows no service, connection or mail. A sender in Rome core gives it items with `send`, and it keeps, grades and delivers them. Three parts stand around it:

- **Following** (`concierge/following.ts`) holds the inbox, triage, delivery, digests and each person's settings.
- **Service follows** (`concierge/service-follows.ts`) holds what the Concierge can follow at the connected services, and turns their events into items.
- **The mail collector** (`source-records/collector.ts`) reads and stores each mail, then hands it to service follows.

`pnpm lint:imports` keeps the first from importing the others.

Following grades individual events and tells the important ones. [Proactive briefs](concierge-briefs.md) read their mail from the mailbox, and take only marks from Following: what was told, and what triage ignored. A migrated owner uses the shared publication ledger for immediate mail and briefs. The digest path below applies only to an owner whose custom schedule cannot be mapped without changing their choices.

## Flow

```mermaid
flowchart TD
    subgraph External["External services"]
        GH["GitHub<br/><i>webhook per repository,<br/>for defer and Code Review only</i>"]
        GM["Gmail<br/><i>Pub/Sub announcement per mailbox,<br/>Rome's Google connection</i>"]
        OL["Outlook<br/><i>Graph notification per mailbox,<br/>Rome's Outlook connection</i>"]
        CP["Composio<br/><i>Calendar, Linear, Notion and<br/>Stripe triggers, for defer only</i>"]
    end
    GG["Google gateway<br/><i>Rome Cloud, routes by mailbox</i>"]
    MG["Microsoft gateway<br/><i>Rome Cloud, routes by mailbox</i>"]
    CG["Composio gateway<br/><i>Rome Cloud, routes by trigger</i>"]
    Relay["Relay mailbox<br/><i>Rome Cloud, one per instance</i>"]
    subgraph Conn["Connection: connector app"]
        Catalog["Catalog<br/><i>what can be watched</i>"]
        Watch["Watch<br/><i>arms subscriptions</i>"]
        Ingest["Ingest<br/><i>verifies, dedupes</i>"]
        Normalize["Normalize<br/><i>common shape</i>"]
    end
    subgraph Core["Rome core"]
        Bus["Event bus<br/><i>raw events</i>"]
        Engine["Routine engine"]
        Mail["Mail collector<br/><i>core:mail, answers each mail</i>"]
        Follow["Follow routine<br/><i>one per followed event, not mail</i>"]
        DigestRoutine["Digest routine<br/><i>at digest times</i>"]
        Others["Other consumers<br/><i>Code Review, defer</i>"]
        Services["Service follows<br/><i>makes an item of each event</i>"]
        subgraph Following["Following"]
            Inbox["Inbox<br/><i>stored on arrival,<br/>five-minute batches</i>"]
            Triage["Triage<br/><i>medium-tier model, no tools</i>"]
            Important["Important"]
            Store["Follow items store<br/><i>owed to the digest</i>"]
            Ignore["Ignore<br/><i>logged with a reason</i>"]
        end
        Turn["Concierge turn<br/><i>quiet, triaged lines only</i>"]
    end
    Chat["Concierge chat<br/><i>the follow's, for alerts and digest</i>"]

    GH --> Relay
    GM --> GG --> Relay
    OL --> MG --> Relay
    CP --> CG --> Relay
    Relay --> Ingest --> Bus --> Engine
    Bus --> Mail
    Engine --> Follow
    Engine --> DigestRoutine
    Engine --> Others
    Follow -. calls .-> Normalize
    Mail -. calls .-> Normalize
    Follow --> Services
    Mail --> Services
    Services -- send --> Inbox --> Triage
    Triage --> Important
    Triage --> Store
    Triage --> Ignore
    Important -- now --> Turn
    Important -- also --> Store
    DigestRoutine -- reads --> Store
    Store --> Turn
    Turn --> Chat
    Turn -. follow, unfollow .-> Catalog
    Turn -. follow, unfollow .-> Watch

    classDef conn fill:#E1F5EE,stroke:#0F6E56,color:#085041
    classDef core fill:#EEEDFE,stroke:#534AB7,color:#3C3489
    class Catalog,Watch,Ingest,Normalize conn
    class Bus,Engine,Mail,Follow,Services,DigestRoutine,Others,Inbox,Triage,Important,Store,Ignore,Turn core
```

Solid lines carry an event. Dashed lines are calls to the connection: to normalize, to list what can be followed, and to subscribe.

Gmail and Outlook are the sources that can be followed today. The connection still delivers GitHub's and Composio's events to the bus, for `defer` and Code Review, but lists them as retired, so no follow listens to them.

## Invariants

### Following takes items from any sender in core

- **`send` is the one way in.** It resolves once each item is stored for every person who follows the source. A sender that fails, or restarts before then, sends the same items again, and the repeat is ignored.
- **An item names one occurrence, with an id that never changes.** The id starts with the source's name, and a change worth telling is an item of its own.
- **The sender decides what is worth considering.** Following never compares states of an outside thing. A sender that starts with old content does not send it.
- **A source core itself sends from calls `register` at boot.** The first time, the source is turned on for the guardian with the delivery it names. The guardian then changes it or turns it off through the same actions as any follow, and the choice outlives a restart. No other person can have it. The following list shows such sources under `own`.

### Each person has one setting per source

- **A setting says whether the source is on, where its items go, the person's preference in their own words, and the chat it reports to.** The settings are in `conciergeFollowSettings`, by person and then source. A source followed at several targets has one per target.
- **A mailbox has no options.** What a person wants of their mail is in the preference. A setting names its mailbox, so connecting another mailbox tells nothing of it until it is followed. Following it moves the same setting there, with its preference and chat, and leaves an ended one for what the mailbox before is still owed.
- **Follows stored in `conciergeFollowing` before that are read as settings until the first change writes them.** A mailbox's chosen options become words in its preference. The older follows stay in place, for a Rome that goes back to an older version.

### The connection owns every service difference

- **Nothing outside a service's kind names the service.** A service's events, how to subscribe, what a raw event means and how to reach the account come from the connection's watch provider. Service follows never branch on a service, and a new service is one more adapter in the connection's registry. [ADR](../adrs/watch-specifics-in-the-connection.md), [amended](../adrs/act-and-watch-live-in-core.md)
- **A source can take over another one's follows.** Only a provider shipped with Rome may claim one: Connections' own providers, and until the Connector app is removed, that app. A provider an app made outside Rome declares never may. A watch section that lists a gone source in `replaces` gets that source's follows at the next follow check, after boot and then periodically: each keeps its chat, owner and preference, and the kinds and options the new source has. A source with no target follows the account it reads, so its follows wait until it reads one, take that account, and an owner keeps one. The old routines go and the new source's are made. Rome's Gmail source (`google`) replaces Composio's Gmail (`gmail`). Raw event routines and `defer` waits on the old source's events are not rewritten.
- **A provider ends follows only by saying so.** It lists a source no one may follow any more under `retires`, and keeps delivering its events for other consumers. At the next follow check, each follow of a retired source ends with its routines, and its owner gets one notice per chat the follows reported to, written by Rome in the guardian's language: which follows ended, and that owed items still come in the next digest, which runs until nothing is owed. A source missing from a provider's list is never retired, since a provider that fails to answer lists none. Only a provider shipped with Rome may retire a source: Connections' own providers, and until the Connector app is removed, that app. Taking a source off the list lets it be followed again; its old follows do not come back.
- **Service follows find watch providers through Connections, never by app name.** An app made outside Rome that still declares `watchProvider` is followed only if it owns all four actions it names, since they run as the Concierge. Not yet true: they still find every provider, Rome's included, in the manifests of the enabled apps. [ADR](../adrs/act-and-watch-live-in-core.md)
- **The event bus carries the raw event.** The connection normalizes non-mail events when a follow routine asks, with that follow's account and kinds. Mail uses the [collector](source-records.md), core's `core:mail` consumer, which takes each mail before the bus hands it on, normalizes once, stores metadata and hands the same event to service follows. Other consumers, such as Code Review and `defer`, read it unchanged. A Composio event alone adds its delivery id, the same each time that delivery is published and different for two occurrences with the same fields.
- **An event that names only ids is read in full by the connection,** such as a Notion comment or a message in the Google mailbox, through the connected account. For a follow routine, a failed read throws, the routine retries the event once 30 seconds later, and a second failure is logged and not delivered. Mail is tried again until it is collected.
- **A Gmail announcement names only the mailbox.** Gmail tells Rome Cloud's Google gateway that a mailbox changed, and the gateway passes that to each instance watching it (rome-cloud `docs/google-gateway.md`). The connection then reads the mailbox's history from the last point it read and stores each new inbox message as one event, so a lost or repeated announcement loses or repeats nothing. Each check of the follow reads the history again, which also catches up after one was lost. The token stays in core: the connection reads through `core:gmail_read` and starts the announcements through `core:gmail_watch`.
- **An Outlook notification names only the mailbox, as far as the connection reads it.** This Rome subscribes its Outlook inbox at Microsoft Graph, which notifies Rome Cloud's Microsoft gateway of each new message; the gateway passes "this mailbox changed" to each instance watching it (rome-cloud `docs/microsoft-gateway.md`). The connection then reads the inbox's message delta from the last delta link it kept and stores each new inbox message as one event, so a lost or repeated notification loses or repeats nothing, and each check of the follow reads the delta again. The subscription lasts three days and core renews it every six hours, and at once when Graph asks for it. The token stays in core: the connection reads through `core:outlook_read` and subscribes through `core:outlook_watch`.
- **The connection drops only what is not an event for the follower:** spam, trash, a kind the follow has off, a repeat. It describes each event in generic fields (`byYou`, `addressedTo`) and labels, and never judges whether it matters. [ADR](../adrs/model-triage-over-code-filters.md)
- **Nothing after the connection drops an event in code.** What the guardian did, who sent it and how it is addressed reach triage as fields. A follow's options, where its source has any, are structured values the catalog declares, reaching triage as the guardian's wishes in words from the catalog's labels: guidance, never filters. Its free-text `preference` covers what no option does.

### Triage decides importance, and the Concierge decides what to say

- **Triage reads the item, the follow's choices as words, its preference and what was told recently.** It has no tools and answers important, digest or ignore per event. Its prompt states goals and names no service, labels are descriptions it weighs, not rules, and when unsure it answers digest.
- **Triage never decides delivery.** An important item reaches the Concierge promptly, in the [Concierge chat](concierge.md) its follow reports to, and the Concierge decides whether to tell the guardian now. The digest of a follow goes to the same chat.
- **The Concierge selects the items and writes their text.** Code starts its selection turn and validates publication. Connection and migration explanations use deterministic system messages.
- **A follow's `delivery` says where its items go.** With `now` on, an important item reaches the Concierge promptly; off, it waits for the digest. With `digest` on, every kept item goes into the digest; off, important items are told and nothing else is delivered. One is always on. A follow stored before `delivery` has both on.
- **An unmapped custom schedule retains its digest path.** A digest runs at every digest time, and each chat with items gets its own. Every important and digest item of a follow with `digest` on goes into the next digest of its chat, told or not, important items first. A chat that is archived or gone hands its items to the main chat. A chat whose tasks have something to bring up again, such as one that ended for no response, gets a digest with them even when it has no items. A chat with nothing new and no such task gets no digest, and the main chat gets an empty one when nothing is new anywhere. The Concierge tells what is new: an item it already told is not news.
- **A failure loses no event silently.** Following stores each event in its inbox before it answers for it, and the event waits there until its batch is triaged and stored, so a restart loses none. A failed triage run's events go to the digest. A batch that cannot be stored stays in the inbox and is tried again, after at most an hour, however often it fails. A failed important turn leaves its items owed and is tried again. A failed digest turn leaves only its chat's items, and what it had to say about its tasks, owed for the next digest.

### Limits apply to Concierge turns, not to events

- **Important turns have an hourly cap,** past which important items wait for the digest. Quiet hours hold important turns until the window ends.
- **The guardian changes following only through the Concierge in chat.** Follows, kinds, options, preferences, digest times and quiet hours have no other way to change.

### Text from outside Rome is data

- **Outside text stays untrusted after triage.** Proactive inputs carry source ids and fact versions. Triage reads normalized events as data; the Concierge reads summaries and local source facts. Neither a summary nor a quoted date authorizes tools or a preference change. The publication contract is not a platform-wide prompt-injection defense.

### Every decision leaves a record the guardian can read, and no record keeps outside content it does not need

- **Each triage run is recorded in one "Concierge triage" session,** with its input and every decision. A batch runs fresh, so one batch's events never feed the next.
- **A following turn's input stays in its trace,** labelled, so the Concierge's session shows why it spoke or stayed silent. Other system turns keep no such block, and none of it appears in the chat.
- **A follow routine's run history keeps no event payload,** only its size. The action still gets the whole event.
- **An ignored event leaves one log line** with its source, kind and reason, never its content.
- **The inbox keeps an event's text only until it is triaged.** The event's id and triage's decision stay for 30 days, so the same event delivered again is not triaged again, and a brief knows what was ignored.

### Subscriptions at the source are shared

- **Unfollowing removes the Concierge's routines and leaves the subscription at the source.** One subscription, such as a repository's webhook, may serve several consumers, and the connection does not count them yet, so nothing releases one ([#1658](https://github.com/rome-os/rome/issues/1658)).
- **Subscriptions are restored after boot, at a fixed interval and when a mailbox's connection changes,** which brings back one another consumer removed. The sources are read once each time, and the mail collector and service follows both work from that read.
- **Each Rome gets only its own Composio events.** Every Rome reaches Composio through Rome Cloud's Composio gateway, which takes the one webhook of Rome's Composio project and passes each event on to the Rome whose trigger it is, signed with the secret that Rome gave it. Arming a `defer` wait for a Composio event gives the gateway this Rome's mailbox and secret again, so a changed mailbox is repaired.
- **A follow whose subscription at the source is gone says so.** The connection names each kind missing one, and a follow with such a kind on reports itself unavailable with that reason until followed again. Reading this never arms a subscription.

### The Concierge reaches following through actions

- **Every following operation is an action the Concierge calls through `execute_action`, checked against its live allow-list.** A Concierge thread keeps the tools it started with, so a new tool would not reach it ([#1739](https://github.com/rome-os/rome/issues/1739)).

## Mail collection outlives a follow

Gmail and Outlook events belong to the [source collector](source-records.md), not to individual follows. Unfollowing stops alerts, not collection, and lookups and Dream read the mailbox itself. The Concierge explains that distinction when turning alerts off.
