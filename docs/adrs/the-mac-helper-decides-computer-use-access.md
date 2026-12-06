# One long-lived helper per Mac user decides Computer Use access

- **Status**: Accepted
- **Date**: 2026-12-06
- **Design**: [Computer Use](../design/computer-use.md)

## Context

Whether a chat may act on a Mac right now depends on facts that change outside Rome. The person can:
- turn a macOS permission off, or delete it with `tccutil reset`
- turn Computer Use off in the Mac app
- press Stop
- let the Mac sleep

A Mac can also be connected to several Rome instances at once.

The usual design for a remote agent keeps authorization on the server and treats the local program as an executor. Rome started that way and then spread the answer across about eight places:
- macOS
- the helper's parent and worker processes
- the helper's session approval
- the host's session, in a legacy and a scoped form
- the device switch
- Core's request table
- the chat card
- the Mac app's onboarding and settings pages

Each had its own expiry, revoke, and restart behavior. Two acceptance runs and two code reviews in December 2026 (#2958) found nearly every remaining bug between two of these copies:
- the card kept "authorized" after a revoke
- the parent process set a worker's revoke back to "authorized"
- a late approval undid an opt-out
- a card waited forever after a Core restart

The helper today is started for each session and exits afterwards, so nothing on the Mac outlives one session. Per-user rules such as one chat at a time, a cooldown after a deny, and an always-allowed app list need an owner that does.

## Decision

macOS owns its permissions. One long-lived helper per Mac user owns everything else about access: the lease, the user's single slot, the cooldown, and app answers. It makes the final decision before each action. Every other layer mirrors the helper's latest report, ordered by helper run and revision. A mirror may refuse on its own but never allow.

## Alternatives

- **Core decides, and the helper only executes.** This is the common design for remote agents. Rejected because Core cannot see a permission being deleted, the person pressing Stop, or the Mac sleeping. It would act on stale facts between reports, and nothing local would say no to a confused Core.
- **The host on the Mac owns the lease, and the helper keeps a veto on each input.** Rejected because the host and the helper restart independently, so each would keep its own copy of the lease. A Mac connected to two Rome instances runs two hosts, and neither can hold the user's single slot.
- **Every layer keeps its own state and they synchronize.** Rejected because this is the design that produced the bugs above. The layers' expiry and restart rules multiply into states that no single layer's tests reach.
- **Keep a helper per session, with per-user state in a shared file.** Rejected because every session would race on the file, and a crashed session would leave the slot taken with nothing alive to release it.

## Consequences

- The helper becomes a launch agent or login item. Hosts connect to it instead of spawning their own, so the helper admits a connecting process by its macOS user and its Rome signature, or by the person's approval on the Mac for an unsigned host such as the CLI, not by having launched it. A lease is usable only over the connection whose request the person allowed.
- A revision is meaningful only within one helper run, and run numbers rise across helper restarts. A mirror that sees a newer run drops the old state, it ignores reports from an older run, and an ended lease stays ended whatever arrives later.
- Each Rome instance keeps one mirror per Mac, and the Mac app reads the helper directly. Any new surface that shows Computer Use state reads one of these. It never works out state from capabilities, timers, or its own probes.
- A remote surface can lag the Mac. The design doc bounds the lag and requires showing unknown once it is exceeded.
- The legacy session path and controller-auth v1 hold another copy of the state. They are removed after a minimum-version gate.
