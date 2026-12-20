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

Each connection's grant is one state (`Phase`): unauthorized, authorized, renewing, degraded or ended. It changes only through `enter`, in a turn, and every decision reads it there: whether a renewal starts, joins the one running or is skipped, and whether the connection still exists. `renewing` carries its renewal. Leaving `renewing` for any other state cancels the renewal: its answer no longer applies and its waiters go at once. The answer, asked of the platform outside any turn, applies in a later turn only while that renewal is still the state (B3: the renewal stands in for a generation). A fault that arrives during a timed renewal joins it without cancelling it, and once its answer starts to apply it can no longer be cancelled. A stop is checked when each turn starts, in every group.

Not yet as B2 says: a disconnect that takes access back calls the platform inside its turn, bounded by `TAKE_BACK_TIMEOUT_MS`, because the delete must wait for it. Connect attempts move into the actor next (B3 attempt ids, B5 publishing), and with them the setup's own turn.
