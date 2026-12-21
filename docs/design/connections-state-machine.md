# Connection state machine

The part of [Connections](connections.md) that changes a connection's grant. Words not defined here are defined there.

## Purpose

It decides what a connection does when a guardian grants or disconnects it, when a capability reports that the platform rejected its credential, and when a credential is about to expire, so that changes that arrive at once never leave a connection half changed. It answers for one connection at a time: no cell reaches another connection.

## Concepts

**What does a connection wait for?** A connection is in one **state** at a time. In **working** it holds a credential and its capabilities run on it. In **renewing** it still holds that credential while it asks the platform for a new one. In **broken** the platform refused a renewal, so its capabilities stop until a guardian grants again. In **disconnecting** it runs its kind's **disconnect operation**, then is deleted; the store keeps it disconnecting, so a restart runs the operation again. **Unauthorized** holds no credential.

**How does a change reach a connection?** Every change is a **message** to the connection's **group**: the kind and the kinds it excludes share one mailbox. A guardian sends **commands**: grant and disconnect. Rome sends **events**: the timed check, a rejection, a renewal's answer, a rotated credential, a disconnect operation that finished, and boot.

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
  | rotated (current C) | drop | save material, stay | save material → working (same C) | drop | drop |
  | disconnect done (current D) | drop | drop | drop | drop | delete; delete fails → rerun disconnect operation (same D) |

  Whether a grant reaches another account is read from the kind's profile before the message reaches the machine, so `registry-account-guard.test.ts` checks that row.

  While Rome stops, a message is still decided and written, but its cell starts nothing: no renewal, capability or disconnect operation. The next boot starts what the saved state needs.

  A disconnect operation waits at most 5 s for the transports to stop, then tries up to three times, 1 and 2 s apart, each try waiting at most 6 s for the platform: 26 s in all, inside the 30 s the iOS and Android apps wait for a disconnect. A try that finds nothing left at the platform counts as done. When all three fail, the operation still ends, and the disconnect carries why the platform may still hold access.

  Rotation ends a running renewal because that renewal's answer would overwrite the new material; it keeps the credential's ticket because the capability that rotated keeps running on it. A rotated credential whose save fails is sent again, 1 s later and then doubling up to 60 s, until it is saved: the platform has already retired the old material, so the failed save cannot count as nothing happened. Each credential has one save still to land, holding the latest material its capability made: a newer rotation replaces it rather than starting another save, so older material never overwrites newer; a rotation of a credential given up is dropped and changes nothing for the current one. A capability's stop waits until the material it rotated is saved. While Rome stops, it waits at most 5 s for each capability to stop, its last save included; a save waiting out its backoff tries at once when Rome starts to stop, and again every second while it waits; a save that never landed leaves the old material. The platform may refuse it at its first use after boot, and the connection breaks only if it does and the renewal that follows is refused too; Slack's and Discord's apps fetch their current key at boot without showing the stored one. A renewal tries again after 1, 2 and 4 s while the platform cannot answer, and counts as unavailable after that or after 30 s. Any other refusal, including one before the credential expires, breaks the connection.

- **Memory is never newer than the store, and the store never newer than the platform.** A write that fails means nothing happened, except a rotated credential's: the platform made that change already, so it is saved again until it lands.
- **Any request to a platform may get no answer.** A connection never waits for one to decide what to do next.

## Behavior at the edges

1. **A grant answers once the grant is saved and its capabilities started.** A grant to a connection that is disconnecting, to a kind whose excluded kind holds a grant, or that reaches another account than the connection's, is refused. A guardian who wants another account disconnects the old one first. A grant its caller has given up, such as one from a setup cancelled before the grant's turn, writes nothing: the caller's check is read first in the turn.
2. **A disconnect answers once the connection is deleted.** It carries why the platform may still hold access when the disconnect operation failed. A second disconnect waits for the same end. When the delete fails, those waiting hear the failure, and the disconnect runs again on its own. A restart before it ends runs it again at boot. Checked by `registry-lifecycle.test.ts`.
3. **A renewal never holds up a grant or a disconnect.** Checked by `registry-concurrency.test.ts`.

## What it uses

- **Each kind's renewer and disconnect operation.** The machine starts them and reads only their answer.
- **The connections store.** A turn writes it; the copies outside Rome follow it.

## Design decisions

### Chosen

1. **One writer: a turn of the group's mailbox.** Every change to a connection's state, memory and store row is made in a turn, so no two changes interleave and no lock is needed.
2. **A turn never waits on anything outside Rome's process.** It decides and writes the local database. A renewal, a disconnect operation and a transport's stop run beside the mailbox and post their result as an event.
3. **Each kind of work has its own ticket from one counter.** A rotation makes only the renewal's ticket stale, so a capability's next rotation still lands.
4. **Design for the worst case that cannot be avoided: any request may vanish.** A result never seen counts as never happened, and is retried later. A finding that reaches the same end another way, such as a renewal answer lost at shutdown, is accepted.
5. **Defend only against what cannot be avoided.** A platform that breaks its own contract is fixed in its kind, not guarded against here.
6. **The state machine knows nothing of a kind.** Each kind gives a renewer and a disconnect operation, and the machine treats every kind the same.
7. **Storage is the layer below.** The machine decides when to save, what and in which order; the store promises that each save is whole or not at all, and that a save tried again eventually lands. The copies a consumer outside Rome reads (token files, `gh`'s login) follow the database in order without the turn waiting.
8. **Every background operation has an end.** A renewal ends as unavailable after its retries or 30 s. A disconnect operation ends after three tries, with a warning when none took the access back.
9. **One connection, one machine.** Replacing one account with another is the guardian's two steps, a disconnect and a connect, never a cell that ends one connection and starts another.
10. **Boot is a message.** Rome reads only the store at boot and sends each connection a boot event, so a restart, a failed delete and a guardian's disconnect all reach "a disconnect operation is running" by the same cell.

### Decided against

1. **A lock per connection, per grant and per excluded pair of kinds.** Each guarded one path, and a change that crossed two took them in turn, which left the interleavings that review kept finding.

2. **A rotation that brings a broken grant back.** A rotation changes material Rome keeps, such as WhatsApp's keys, and does not show that the platform accepts it: WhatsApp saves its last keys while it stops after an unlink. Every kind that rotates breaks only on a real rejection, so a rotation in broken is dropped.

### Accepted limits

1. **A disconnect resumed at boot warns only in the log.** The guardian who asked for it heard that Rome stopped; when all three tries after the restart fail, the connection is deleted and the "may still hold access" reason is logged, not shown.
2. **A platform that renews a credential and then rejects the new one renews on every use.** No count of renewals per rejection is kept.
