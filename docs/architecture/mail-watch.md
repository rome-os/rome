# Mail watch

How Rome hears of new mail in a connected Gmail or Outlook mailbox, and why it misses none and tells none twice. The shared code is in [`mail-watch.ts`](../../packages/core/src/connections/mail-watch.ts). What only Gmail or Outlook does is in [`gmail/watch.ts`](../../packages/core/src/connections/gmail/watch.ts) and [`outlook/watch.ts`](../../packages/core/src/connections/outlook/watch.ts).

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

Each page of changes is one transaction. It publishes an event for each new mail and stores the new place. A crash keeps both or neither. The event's id is the kind, the mailbox and the mail's id, and [Events](../design/events.md) drops an id that it saw in the last eight days.

The event names the mail and holds none of its text. Whoever needs more reads it through the connection.

| Kind | Topic |
| --- | --- |
| Gmail | `provider:event:google.gmail_new_message` |
| Outlook | `provider:event:microsoft.outlook_new_message` |

The publisher of both is `connector`. A routine can match on it, so it is part of the contract.

## A check renews and catches up

A check renews the watch and then reads, so it also finds mail that no request told of. It runs a minute after start, every six hours, and when a connection is made, fixed or removed. A follow or an event wait asks for one too. The service and the gateway keep a watch for at least a day, so one failed check ends nothing.

- Each renewal sends the address that the relay mailbox has now, and the same signing secret.
- A mailbox that is connected again, or another one, starts from now. A watch never reads mail from before it began.
- A broken connection keeps its watch and its place. The watch of a disconnected mailbox is removed, and its gateway is told to stop.
- When the service has lost the place, Gmail goes on from now, because it keeps no older history. Outlook reads again from an hour before the last whole read, at most a day back.

## What the relay hears

The relay holds back the requests behind one that it has to send again. So the watch asks for another try only when that may work within seconds.

| Answer | When |
| --- | --- |
| `taken` | what is new was stored, nothing is watched, or only the guardian can fix the connection |
| `not_yet` | the read failed and may work soon, or routines do not listen yet |
| `rejected` | the gateway's signature is missing or wrong |

## One place holds a mailbox's watch

`watch_state` has one row for each kind: the connection, the mailbox, the signing secret, the place, and what Outlook needs to renew its subscription. The access token stays in the connection's Actor.

A Rome whose Connector app watched the mailbox has the same facts in the settings `gmailWatches` and `outlookWatches` and in the app's own settings. Core copies them once at boot, so reading goes on from the same place. The old rows stay until the mailbox is disconnected. A Rome that goes back to an older version reads on from them, and Events drops what it already told. Events remembers for 8 days, so after a longer stay on the older version, delete the `google` and `microsoft` rows of `watch_state` before the upgrade: core then copies the newer position.
