# Mail watch

How Rome hears of new mail in a connected Gmail or Outlook mailbox, and why it misses none and tells none twice. Gmail's new mail is the event `new_message` of its connection: [`new-mail.ts`](../../packages/core/src/concierge/new-mail.ts) subscribes to it for each connected mailbox, [`mail-events.ts`](../../packages/core/src/connections/mail-events.ts) receives it, and [`gmail/events.ts`](../../packages/core/src/connections/gmail/events.ts) holds what only Gmail does. Outlook does not come through Connections yet: its code is in [`mail-watch.ts`](../../packages/core/src/connections/mail-watch.ts) and [`outlook/watch.ts`](../../packages/core/src/connections/outlook/watch.ts).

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

The watch then reads what is new since the place where it last stopped: Gmail's history, or the delta of Outlook's inbox. A request that is lost or sent twice therefore does no harm, because the next one reads the same stretch.

## The events and the place are kept together

Each page of changes is one transaction. It publishes an event for each new mail and stores the new place. A crash keeps both or neither. The event's id is the service, the mailbox and the mail's id, and [Events](../design/events.md) drops an id that it saw in the last eight days.

The event names the account and the mail, and holds none of its text. Whoever needs more reads it through the connection.

| Kind | Topic |
| --- | --- |
| Gmail | `provider:event:gmail.new_message` |
| Outlook | `provider:event:microsoft.outlook_new_message` |

The publisher of both is `connector`. A routine can match on it, so it is part of the contract.

Gmail's topic was `provider:event:google.gmail_new_message` before. The upgrade moves saved routines, event waits and mail still to be collected. An app that names the old topic hears nothing until it is changed.

## A check renews and catches up

A check renews the watch and then reads, so it also finds mail that no request told of. It runs every six hours and when a connection is made or fixed. A check that fell due while Rome was off runs when it starts, and Outlook's runs at each start. The service and the gateway keep a watch for at least a day, so one failed check ends nothing.

- Every connected mailbox is subscribed to, whether or not anyone follows it. One that could not be is tried again after a minute, then after twice as long each time, up to an hour.
- Each renewal sends the address that the relay mailbox has now, and the same signing secret.
- While Gmail's watch cannot be renewed, its mail is read every ten minutes.
- A mailbox that is connected again, or another one, starts from now. A watch never reads mail from before it began.
- A broken connection keeps its watch and its place. The watch of a disconnected mailbox is removed, and its gateway is told to stop.
- When the service has lost the place, Gmail goes on from now, because it keeps no older history. Outlook reads again from an hour before the last whole read, at most a day back.

## What the relay hears

The relay holds back the requests behind one that it has to send again. So the watch asks for another try only when that may work within seconds.

| Answer | When |
| --- | --- |
| `taken` | what is new was stored. For Outlook also when nothing is watched, or only the guardian can fix the connection |
| `not_yet` | the read failed and may work soon, or routines do not listen yet. For Gmail also while its connection is broken |
| `rejected` | the gateway's signature is missing or wrong. For Gmail also when the connection is gone |

## One place holds a mailbox's watch

Gmail's signing secret and place are the `syncState` of its connection, in `connection_sync_states`. Outlook's are in the `microsoft` row of `watch_state`, with what it needs to renew its subscription. The access token stays in the open account.

An earlier Rome kept Gmail's in the `google` row of `watch_state`, and one whose Connector app watched the mailbox kept them in the settings `gmailWatches` and in the app's own settings. Core takes them over once at boot and deletes the old rows, so reading goes on from the same place and no mail is told twice. A Rome that goes back to an older version starts Gmail from now. Outlook's old settings, `outlookWatches`, stay until the mailbox is disconnected.
