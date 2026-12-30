# Mail watch

How Rome hears of new mail in a connected Gmail or Outlook mailbox, and why it misses none and tells none twice. New mail is the event `new_message` of a mailbox's connection. [`new-mail.ts`](../../packages/core/src/concierge/new-mail.ts) listens to it for each mailbox that someone follows, a routine or an event wait listens for itself, and Connections asks the service for what is listened to. [`mail-events.ts`](../../packages/core/src/connections/mail-events.ts) receives it. What only Gmail or Outlook does is in [`gmail/events.ts`](../../packages/core/src/connections/gmail/events.ts) and [`outlook/events.ts`](../../packages/core/src/connections/outlook/events.ts).

```mermaid
flowchart LR
    Service["Gmail or Outlook"] --> Gateway["Rome Cloud's gateway<br/>for the service"]
    Gateway -- "this mailbox changed,<br/>signed" --> Relay["Relay mailbox"]
    Relay --> Watch["Mail watch"]
    Watch -- "what is new since<br/>the last place?" --> Service
    Watch -- "one event per mail,<br/>and the new place" --> Events["Events"]
    Events --> Collector["Mail collector"]
    Events --> Others["Routines and event waits"]
```

## A request says only that a mailbox changed

Gmail tells Rome Cloud's Google gateway, and Microsoft Graph tells its Microsoft gateway (rome-cloud `docs/google-gateway.md` and `docs/microsoft-gateway.md`). The gateway sends a signed request to the relay mailbox of each Rome that watches the mailbox.

It keeps one URL and one secret for each Rome, so every mailbox of a service has the same: `…/h/abc/gmail` or `…/h/abc/outlook`, and the row `rome_cloud` of `watch_state`. Each connection is shown each request, and takes it when it names its own mailbox.

The watch then reads what is new since the place where it last stopped: Gmail's history, or the delta of Outlook's inbox. A request that is lost or sent twice therefore does no harm, because the next one reads the same stretch.

## The events and the place are kept together

Each page of changes is one transaction. It publishes an event for each new mail and stores the new place. A crash keeps both or neither. The event's id is the service, the mailbox and the mail's id, and [Events](../design/events.md) drops an id that it saw in the last eight days.

The event names the account and the mail, and holds none of its text. Whoever needs more reads it through the connection.

| Kind | Topic |
| --- | --- |
| Gmail | `provider:event:gmail.new_message` |
| Outlook | `provider:event:outlook.new_message` |

The publisher of both is `connector`. A routine can match on it, so it is part of the contract.

The topics were `provider:event:google.gmail_new_message` and `provider:event:microsoft.outlook_new_message` before. The upgrade moves saved routines, event waits and mail still to be collected. An app that names an old topic hears nothing until it is changed.

## A check renews and catches up

A check renews the watch and then reads, so it also finds mail that no request told of. It runs every six hours, and when someone begins to listen to a mailbox. A connection that is fixed goes on from the last check, and what the gateway announced meanwhile causes a read. A check that fell due while Rome was off runs when it starts. The service and the gateway keep a watch for at least a day, so one failed check ends nothing.

- Only a mailbox that someone listens to is watched: a person who follows it, a routine or an event wait. When the last of them stops, its watch is removed and its gateway is told to stop.
- A follow names the mailbox's own address, which can differ from the account it is connected under. After a start, a mailbox that was watched stays so until it has said its address, and a follow that matches no account has all of them watched until then.
- The Concierge listens before Connections starts, and does not stop when Rome shuts down. So a restart asks the service nothing, and ends no watch.
- A watch that could not begin because no answer came is tried again every minute. One that was refused is tried again with the next check, or when its connection changes.
- Each renewal sends the address that the relay mailbox has now, and the one signing secret.
- While the watch cannot be renewed, the mail is read every ten minutes.
- A mailbox that is connected again, followed again after nobody listened to it, or another one, starts from now. A watch never reads mail from before it began.
- A broken connection keeps its watch and its place, and stores what the gateway announces. The mail is read after the reconnect. The watch of a disconnected mailbox is removed, and its gateway is told to stop.
- When the service has lost the place, Gmail goes on from now, because it keeps no older history. Outlook reads again from an hour before the last whole read, at most a day back.

## What the relay hears

The relay holds back the requests behind one that it has to send again. So the watch asks for another try only while nothing can take the request.

| Answer | When |
| --- | --- |
| `taken` | Rome has stored that the mailbox must be read. The read follows at once, and is tried again after a minute when it fails |
| `not_yet` | routines do not listen yet, a connection starts (for up to two minutes), the mailbox is not subscribed to yet, or a check failed just before a restart |
| `rejected` | the gateway's signature is missing or wrong, or no connection has the mailbox it names |

## One place holds a mailbox's watch

The place, and what Outlook needs to renew its subscription, are the `syncState` of the connection, in `connection_sync_states`. The access token stays in the open account.

An earlier Rome kept them in the `google` and `microsoft` rows of `watch_state`, and one whose Connector app watched the mailbox kept them in the settings `gmailWatches` and `outlookWatches` and in the app's own settings. Core takes them over once at boot and deletes the old rows, so reading goes on from the same place and no mail is told twice. A Rome that goes back to that version starts from now.

A later one had a URL and a secret for each mailbox, `…/h/abc/gmail/<connection id>`, with the secret in `syncState`. The first start after the upgrade gives the gateway the new ones, and what was signed with the older secret is taken for as long as the connection stays. A Rome that goes back to that version gives the gateway its own again at its first start, and reads on.
