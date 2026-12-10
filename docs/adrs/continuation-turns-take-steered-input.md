# Continuation turns take steered input

- **Status**: Accepted
- **Date**: 2026-12-08
- **Concept**: [conversational inputs](../concepts/sessions.md#conversational-inputs)

## Context

A task chat often wakes itself: a check it set with `defer` comes due, an approved action runs, or Rome continues a turn a restart or a usage limit cut off. These turns used to be `after` turns, outside the input queue, so a message its owner or the Concierge sent while one ran was never steered in. It waited for the whole turn, which can run tens of minutes while the task fixes a review or waits on CI, and nothing said so. Such a turn carries on the chat's own conversation: its result goes to the same reader as a message's turn, and no caller waits on it for a result of its own.

## Decision

A turn that carries on a chat's own work submits `priority: "continue"`. It waits in the input queue for a turn of its own, and a `next` input that arrives while it runs is steered into it, as into a message's turn. Turns that answer a caller (an action, an app, a subagent, a connected account) stay `after`, and a Concierge chat's turns never continue.

## Alternatives

- Keep continuations `after` and only report the wait. Rejected because the owner's correction still cannot reach work that runs for tens of minutes, which is what steering exists for.
- Supersede the continuation with the message (`now`). Rejected because an interrupt cannot retract the tools the continuation already ran, and the work is the task's own, not something to drop.
- Make every `after` turn steerable. Rejected because action, app and subagent callers need one turn and one result per call; a message joining their turn would mix it into a result that belongs to them.
- Let the Concierge's own wake-ups take steered input too. Rejected because its owner's messages each need their own answer and status; a message folded into a digest or a report turn loses both.

## Consequences

A message sent during a wake-up reaches the model at the wake-up's next model request, like one sent during a message's turn, and its status follows the same rules. A continuation queued behind a running turn waits for its own turn and does not hold back a message behind it. Code that starts a continuation of a chat's work passes `continues` (backend turns) or `priority: "continue"`, and new kinds of `after` callers stay `after` unless they carry on the chat's own work.
