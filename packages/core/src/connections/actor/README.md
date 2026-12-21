# Connection group actors

How Connections keeps each connection's state correct under concurrency. What callers can rely on is in [`docs/design/connections.md`](../../../../../docs/design/connections.md), Behavior at the edges 11–13. This page is internal: nothing outside `connections/` sees an actor or an Effect type. Work items: rome-os/rome#3802.

## Rules

- **A1 One actor per connection group.** A group is every kind joined to another through `excludes`, in either direction; today only the two GitHub kinds share one. The actor owns every connection of the group and every connect attempt for it, including one for an account that has no connection yet. Per connection is not enough: one account one connection, new-account attempts, a fix that reaches another account and kind exclusion all span connections.
- **A3 Reads skip the actor.** Sending, hearing and agent tools read the credential the actor last published. Only changes queue.
- **B0 Commands and events.** A command is a request from outside; it may be refused, and a refusal answers with the current state. An event is a fact: a platform report, the result of spawned work, a timer firing. An event is applied, or dropped as stale; it gets no answer.
- **B1 One at a time, never waiting on the network.** The mailbox is handled in arrival order. Handling does in-memory decisions and the database write, then takes the next item.
- **B2 Slow work runs beside the mailbox.** Renewing a token, checking a credential at the platform, taking access back on disconnect and starting a transport run in a spawned fiber, which posts its result as an event.
- **B3 Generations decide what is stale.** Each connect attempt has an id and a named step; each connection's grant gets a new generation whenever it changes. Spawned work carries the generation it started under, and its result is dropped once that generation has passed. Setup requests from clients are checked the same way. This replaces the epoch counter and every "is this credential still current" check.
- **B3a Dropping never hides feedback.** Only internal events are dropped, when the guardian already sees a newer state. A stale command is refused with the current state, and an attempt that a newer one replaced ends as replaced, which is published.
- **B4 Saved before it counts.** A connect still writes the credential, the profile and a participant's write in one transaction. Memory changes only after it commits, then the state is published.
- **B5 Every change is published** to whoever follows the group.
- **B6 Nothing is persisted.** A restart rebuilds the actors from the database, and connect attempts in progress are lost.

## Effect conventions

- One `ManagedRuntime` runs every Effect in Connections; only `connections/` imports `effect` (`lint/rules/contexts.ts`).
- An actor is built from `Queue`, one fiber, and `Effect.forkChild` for spawned work, so stopping the actor interrupts its work (`group-actor.ts`). No cluster `Entity`.
- Dependencies become services when Effect code first uses them, and tests swap them as a layer.
- Errors crossing the Promise API are the existing error classes.
- Timers and backoff are `Schedule`s, so tests can drive them with `TestClock`.

## Where the move stands

Every change to a group's connections runs as one turn on its actor (`ConnectionRegistry.inGroupTurn`): connect, grant, revoke, remove, disconnect, a break, applying a renewal, and a setup's final write. That replaced the five locks. A turn runs in-memory decisions and the database write; a call made inside a turn runs as part of it, by passing the turn on or by calling a `…InTurn` method.

A grant's state changes only through its state machine, below. A stop is checked when each turn starts, in every group.

Not yet as B2 says: a disconnect that takes access back calls the platform inside its turn, bounded by `TAKE_BACK_TIMEOUT_MS`, because the delete must wait for it; next it becomes a "taking back" state kept in the store, with the call beside the mailbox. Connect attempts move into the actor after that (B3 attempt ids, B5 publishing), and with them the setup's own turn.

## The grant's state machine

`decide(state, message)` in [`grant-machine.ts`](../grant-machine.ts) answers every change to a connection's grant as one step: a write, the next state, then what follows (start or stop capabilities, custody, a renewal beside the mailbox). The connection runs the step in that order, so memory is never newer than the store: a failed write changes nothing, and a restart reads the store and goes on. Its test is the table, one case per cell.

| Message | Unauthorized | Working | Renewing | Broken |
|---|---|---|---|---|
| Grant | → working | → working | cancel renewal → working | → working |
| Revoke | saved (its participant runs), custody left alone | → unauthorized | cancel → unauthorized | → unauthorized |
| Remove | leaves the registry | leaves, custody cleared | leaves, custody cleared | leaves, custody cleared again |
| Renewal pass | drop | due: → renewing (due) | drop | drop |
| Credential rejected (gen) | drop | stale gen: drop; else → renewing (rejected) | stale gen: drop; else the running renewal answers it | drop |
| Renewal answer (task) | drop | drop | other task: drop; renewed: → working on it; refused (`needs-fix` or a throw): → broken, but a timed renewal of a credential not yet expired → working, kept; `RenewalUnavailable`: → working, kept | drop |
| Rotated material (gen) | drop | stale gen: drop; else save it, same state | as working | drop |
| Taken back, delete failed | drop | → broken | → broken | → broken |
| Stop | | | → working, renewal cancelled | |

- **The state is held by nobody else.** A credential's `gen` names it; a capability built on it reports a rejection with that `gen`, so a report about a replaced credential is dropped without asking whether the capability is still live.
- **A load asks no platform.** A held credential starts as working even once expired; a use or the next renewal pass finds out.
- **Every rejection renews once; no count is kept.** A platform that renews a credential and then refuses it is not defended against: that is a kind reporting a non-credential error as a rejection, fixed in the kind.
- **A take-back waits for every renewal still asking the platform,** even one the grant stopped waiting for, and warns when one of those may have minted a token it did not take back. A renewal that has not answered in 30 s counts as no answer, so every one ends.
- **A timed renewal breaks nothing early.** A renewer can refuse with no platform asked (no refresh token), so a credential no use rejected is kept until it expires.
- **Custody belongs to a grant that was given.** Two kinds may share the artifacts (github and github_app), so removing a grant never given leaves them alone; removing a broken one clears them again, since a failed clear is only logged.
- **Rotated material is a message like any other,** so saves keep their order. A turn waits on no capability except a disconnect that takes access back, which waits at most 10 s for them to stop, and no such kind saves material as it stops.
- **Stopping is a state of every group, not a second way to write.** Once Connections stop, commands are refused and events are still handled: renewals stop, capabilities stop and flush their last rotation through the mailbox, and only then do the mailboxes close.
- **A turn runs in its caller's async context,** not the context of whoever created the group's actor, so the logger names the right session.
- **A renewal pass waits for no platform.** The timer sends the pass and schedules the next one; a connection already renewing ignores it.
- **A cancelled renewal lets its waiters go at once,** and its answer is dropped before it reaches the actor. Once the platform has answered there is nothing to cancel: applying the answer is a turn like any other.
