# Connection state machine

The part of [Connections](connections.md) that changes a connection's grant. Words not defined here are defined there.

## Purpose

It decides what a connection does when a guardian grants or disconnects it, when a capability reports that the platform rejected its credential, and when a credential is about to expire, so that changes that arrive at once never leave a connection half changed. It answers for one connection at a time: no cell reaches another connection.

## Concepts

**What does a connection wait for?** A connection is in one **state** at a time. In **working** it holds a credential and its capabilities run on it. In **renewing** it still holds that credential while it asks the platform for a new one. In **broken** the platform refused a renewal, so its capabilities stop until a guardian grants again. In **disconnecting** it runs its kind's **disconnect operation**, then is deleted; the store keeps it disconnecting, so a restart runs the operation again. **Unauthorized** holds no credential.

**How does a change reach a connection?** Every change is a **message** to the connection's **group**: the kind and the kinds it excludes share one mailbox. A guardian sends **commands**: grant and disconnect. Rome sends **events**: the timed check, a rejection, a renewal's answer, a disconnect operation that finished, and boot.

**How is a late answer told apart?** Each piece of work a connection waits for has a **ticket** from one counter: the credential in use, the renewal running, the disconnect running. An event carries the ticket of the work it answers, and a ticket that is not the current one is dropped.

| Word | What it is |
|---|---|
| State | One of unauthorized, working, renewing, broken, disconnecting. |
| Message | A command or an event, handled one at a time by the connection's group. |
| Ticket | The number of one piece of work: a credential, a renewal, a disconnect. |
| Disconnect operation | What a kind does at the platform when a connection ends, such as asking a gateway to let go of Rome's tokens. Most kinds do nothing. |

## Constraints

- **The table below is the behavior.** A message in a state does what its cell says. Behavior the table does not name is added to the table before it is coded; "the old code did this" is no argument. Partly checked: `grant-machine.test.ts` checks every cell of the decision, not each action's effect.

  Each cell: the write first, then the next state, then what starts. "Drop" changes nothing. Tickets: C = credential, R = renewal, D = disconnect.

  | Message | Unauthorized | Working | Renewing | Broken | Disconnecting |
  |---|---|---|---|---|---|
  | boot | stay | start missing capabilities | — | stay | rerun disconnect operation (new D) |
  | grant | save → working (new C), start capabilities | same | same | same | refused |
  | grant, another account | — | refused | refused | refused | refused |
  | disconnect | save disconnecting → disconnecting (new D), stop capabilities, run disconnect operation | same | same | same | wait for the same end |
  | tick, due | drop | → renewing (new R), renew beside the mailbox | drop | drop | drop |
  | rejected (current C) | drop | → renewing (new R), renew | drop | drop | drop |
  | renewal answer: renewed (current R) | drop | drop | save → working (new C), restart capabilities; save fails → working (old C) | drop | drop |
  | renewal answer: refused (current R) | drop | drop | save broken → broken, stop capabilities; save fails → working (old C) | drop | drop |
  | renewal answer: unavailable (current R) | drop | drop | → working (old C) | drop | drop |
  | disconnect done (current D) | drop | drop | drop | drop | delete; delete fails → rerun disconnect operation (same D) |

  Whether a grant reaches another account is read from the kind's profile before the message reaches the machine, so `registry-account-guard.test.ts` checks that row. The row is for a kind that holds one account. Where a kind holds several, such a grant never reaches this connection's machine: it goes to the connection that has the account, or to a new one, and this connection stays as it was ([connections.md](connections.md)).

  While Rome stops, a message is still decided and written, but its cell starts nothing: no renewal, capability or disconnect operation, and no capability is rebuilt after its connection to the platform dropped. The next boot starts what the saved state needs.

  A disconnect operation waits at most 5 s for the transports to stop, gives a service that sends events at most 3 s to end them, then tries up to three times, 1 and 2 s apart, each try waiting at most 6 s for the platform: 29 s in all, inside the 30 s the iOS and Android apps wait for a disconnect. A try that finds nothing left at the platform counts as done. When all three fail, the operation still ends, and the disconnect carries why the platform may still hold access.

  A renewal tries again after 1, 2 and 4 s while the platform cannot answer, and counts as unavailable after that or after 30 s. Any other refusal, including one before the credential expires, breaks the connection.

- **Memory is never newer than the store, and the store never newer than the platform.** A write that fails means nothing happened.
- **Any request to a platform may get no answer.** A connection never waits for one to decide what to do next.

## Behavior at the edges

1. **A grant answers once the grant is saved and its capabilities started.** A grant to a connection that is disconnecting, to a kind whose excluded kind holds a grant, or, for a kind that holds one account, that reaches another account than the connection's, is refused, and so is a grant that makes a new connection of a kind that holds one account while it holds one. A guardian who wants another account of such a kind disconnects the old one first. A grant its caller has given up, such as one from a setup cancelled before the grant's turn, writes nothing: the caller's check is read first in the turn.
2. **A disconnect answers once the connection is deleted.** It carries why the platform may still hold access when the disconnect operation failed. A second disconnect waits for the same end. When the delete fails, those waiting hear the failure, and the disconnect runs again on its own. A restart before it ends runs it again at boot. Checked by `registry-lifecycle.test.ts`.
3. **A renewal never holds up a grant or a disconnect.** Checked by `registry-concurrency.test.ts`.

## What it uses

- **Each kind's renewer and disconnect operation.** The machine starts them and reads only their answer.
- **The connections store.** A turn writes it; the copies outside Rome follow it.

## Design decisions

### Chosen

1. **One writer: a turn of the group's mailbox.** Every change to a connection's state, memory and store row is made in a turn, so no two changes interleave and no lock is needed.
2. **A turn never waits on anything outside Rome's process.** It decides and writes the local database. A renewal, a disconnect operation and a transport's stop run beside the mailbox and post their result as an event.
3. **Each kind of work has its own ticket from one counter.** A renewal's answer that comes after a new grant names a renewal that has ended, so it is dropped.
4. **Design for the worst case that cannot be avoided: any request may vanish.** A result never seen counts as never happened, and is retried later. A finding that reaches the same end another way, such as a renewal answer lost at shutdown, is accepted.
5. **Defend only against what cannot be avoided.** A platform that breaks its own contract is fixed in its kind, not guarded against here.
6. **The state machine knows nothing of a kind.** Each kind gives a renewer and a disconnect operation, and the machine treats every kind the same.
7. **Storage is the layer below.** The machine decides when to save, what and in which order; the store promises that each save is whole or not at all. The copies a consumer outside Rome reads (token files, `gh`'s login) follow the database in order without the turn waiting.
8. **Every background operation has an end.** A renewal ends as unavailable after its retries or 30 s. A disconnect operation ends after three tries, with a warning when none took the access back.
9. **One connection, one machine.** Replacing one account with another is the guardian's two steps, a disconnect and a connect, never a cell that ends one connection and starts another.
10. **Boot is a message.** Rome reads only the store at boot and sends each connection a boot event, so a restart, a failed delete and a guardian's disconnect all reach "a disconnect operation is running" by the same cell.
11. **What a capability keeps for itself is its own.** The machine holds only the grant: credential, renewal, broken, disconnecting. What a capability changes while it runs, such as WhatsApp's session keys or the key Rome Cloud gives Slack and Discord on each start, is its own state, kept beside the grant and written by the capability alone, outside the mailbox. It belongs to the grant it was built on: a new grant starts without it, a save after that grant is gone does nothing, and it goes with the connection. A capability that keeps one awaits its last save in stop(). Slack's and Discord's key is a cache, which Rome Cloud gives again on each start.

### Decided against

1. **A lock per connection, per grant and per excluded pair of kinds.** Each guarded one path, and a change that crossed two took them in turn, which left the interleavings that review kept finding.

2. **A capability's changing material saved as the credential, through the mailbox.** Each save was a message that could race a renewal, a new grant or a stop, and needed retries, a check for the newest and a wait at stop. Slack's and Discord's key is a cache, and WhatsApp's keys do not authorize anything the machine decides on, so both became the capability's own state (11).

### Accepted limits

1. **A disconnect resumed at boot warns only in the log.** The guardian who asked for it heard that Rome stopped; when all three tries after the restart fail, the connection is deleted and the "may still hold access" reason is logged, not shown.
2. **A platform that renews a credential and then rejects the new one renews on every use.** No count of renewals per rejection is kept.
