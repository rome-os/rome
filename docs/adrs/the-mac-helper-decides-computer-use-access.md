# The Mac helper decides Computer Use access, and every other layer mirrors it

- **Status**: Accepted
- **Date**: 2026-12-06
- **Design**: [Computer Use](../design/computer-use.md)

## Context

Whether a chat may act on a Mac right now depends on facts that change outside Rome. The person can turn a macOS permission off in System Settings, delete it with `tccutil reset`, turn Computer Use off in the Mac app, press Stop, or walk away until a lease times out. Only the helper on the Mac can observe these facts and enforce them before input reaches an app.

Until this decision, the same answer was kept in about eight places, each with its own expiry, revoke, and restart behavior:

- macOS
- the helper's parent and worker processes
- the helper's session approval
- the host's per-chat session, in a legacy and a scoped form
- the device switch
- Core's request table
- the chat card
- the Mac app's onboarding and settings pages

Two acceptance runs and two code reviews (December 2026, tracked in #2958) found that nearly every remaining bug sat between two of these copies:

- the card still showed "authorized" after a revoke
- the parent process set a worker's revoke back to "authorized"
- a late approval undid an opt-out
- a card waited forever after a Core restart

Each fix aligned one pair of copies. Each feature added another copy.

Shipped computer-use products converge on the same split. The local executor checks before every action, and remote surfaces show a cached state that each product admits may lag. Examples are Claude desktop and Cowork, the OpenAI Work local agent, and Windows agent workspace.

## Decision

The helper is the only place that decides whether an action may run. It owns the macOS permissions, the switch as applied on the Mac, the lease, and app answers. It reports each change with a rising revision. The host, Core, the chat card, and the Mac app keep the latest report and never move a status toward "allowed" on their own. A higher revision always replaces a lower one, whatever the two statuses are.

## Alternatives

- **Core decides, and the helper only executes.** Rejected: Core cannot see a macOS permission being deleted or the person pressing Stop. It would act on stale facts between reports, and a compromised or confused Core could drive the Mac with nothing local saying no.
- **Every layer keeps its own state and they synchronize.** Rejected: this is the design that produced the bugs above. Each layer's expiry and restart rules multiply the states, and unit tests in each layer pass while the layers disagree.
- **The host on the Mac decides, and the helper only executes.** Rejected: the host is a Node process without the macOS permissions. It can only ask the helper, so its answer is always a copy.
- **Remote surfaces ask the helper synchronously before showing anything.** Rejected: the Mac is often offline or asleep. The surfaces still need a cached state, and they must say when it is stale.

## Consequences

- Any new surface that shows Computer Use state reads the helper's latest report through one shared source. It does not derive state from capabilities, timers, or its own probes.
- Core may refuse on its own, for example a shared chat or a busy Mac. It may never allow on its own.
- A remote surface can show an outdated "active" for a few seconds after a revoke. The Mac refuses the next action anyway. The design doc bounds this delay.
- The helper must detect revocation without trusting cached macOS answers. That costs a heartbeat and a probe per check.
- The legacy session path and controller-auth v1 hold a second copy of the state, so they are removed after a minimum-version gate.
