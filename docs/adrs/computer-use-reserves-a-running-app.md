# Computer Use reserves a running app and addresses each window

- **Status**: Accepted
- **Date**: 2026-12-15
- **Design**: [Computer Use](../design/computer-use.md)

## Context

A click in a chat can open a document in another window. The person at the Mac can open a different document at the same time. Seeing a window appear tells Rome neither who opened it nor where the next edit belongs.

The documents share a menu bar, keyboard focus and app-wide dialogs. Two agents with separate window reservations can both see Save, even though only one document would receive it. Closing a document can also leave the app running.

## Decision

One Computer Use session reserves one running app instance. The agent can call `computer.bind({bundleId})` without looking up a window first. The bundle ID identifies the app across launches. The helper pins the reservation to the particular process it finds. A relaunch needs a new bind.

When several instances match, bind returns `ambiguous_app`. The agent chooses an entry from `computer.getApps()` by its windows and passes that entry's `instanceId` alongside `bundleId`. A second bind on a reserved instance returns `app_in_use`, keeps the original expiry and discloses no session ID.

Discovery groups window summaries by app instance. Bind returns the session and a tree for each listed window by default. Passing `windows` selects which initial trees to include. An empty list requests summaries alone. Neither option limits the reservation.

Each `computer.get` and `computer.act` takes a `windowId` and returns that window's state plus sibling summaries. An action that opens a document can report its ID immediately. The agent can read the new document without another listing or bind. A get reads once. It has no subscription or wait condition.

## Alternatives

- **Require an initial window ID.** An agent that already knows the bundle ID would have to list windows first. A document closing between discovery and bind would prevent access to the other documents.
- **Bind by display name or PID.** Names vary with localization and can collide. A PID changes on relaunch and macOS can reuse it.

- **Keep one session per window and report new windows.** This saves a listing but still requires a bind per document and lets two sessions compete for Save.
- **Offer app reservations as an opt-in mode.** Keeping window reservations would give the same bind command two meanings. Agents would have to discover the mode and branch on how to address windows, refresh state and handle contention.
- **Keep an optional observation after input.** An agent that skipped the read would have to guess when to look for new windows. A default state reply removes that round trip. The name `get` describes the separate one-time read.
- **Read every window after each action.** Repeating all trees costs time and tokens and could return an unrelated document the person just opened.
- **Follow focus.** A person switching documents could redirect the next edit.
- **Reserve all apps for a task.** Different tasks would lose access to unrelated apps. Allowing tasks to overlap would leave the menu conflict unresolved.
- **Reserve a bundle ID.** Two instances can run the same app. A relaunch would also inherit access from the previous process.

## Consequences

A session survives document changes. The host can infer the session for a window it has seen for the binding caller. Any caller with the session ID can still supply it explicitly. The helper verifies the process, window and destination of shared commands before dispatch.

The initial read can cost more in apps with many windows. The helper shares a response budget and deadline across the selected trees. A caller can request fewer trees, then read a particular window in full. Only one window per session has an active capture. Each window retains its own element numbers for up to 15 seconds. Switching windows never transfers a number to another document.

The host and helper require `sessionApi: 7`. Version 6 callers must replace `computer.windows` with `computer.getApps`, bind by `bundleId` and pass `windowId` to get and act. Trees now appear as `windows[].axTree`. The [command reference](../rome-node.md#screen-control-on-macos) shows both single actions and batches.
