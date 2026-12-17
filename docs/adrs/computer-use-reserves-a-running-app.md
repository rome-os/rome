# Computer Use reserves a running app and addresses each window

- **Status**: Accepted
- **Date**: 2026-12-15
- **Design**: [Computer Use](../design/computer-use.md)
- **Related**: [How session IDs scope the agent's view](computer-use-scopes-state-by-session-id.md)

## Context

A click in a chat can open a document in another window. The person at the Mac can open a different document at the same time. Seeing a window appear tells Rome neither who opened it nor where the next edit belongs.

The documents share a menu bar, keyboard focus and app-wide dialogs. Two agents with separate window reservations can both see Save, even though only one document would receive it. Closing a document can also leave the app running.

## Decision

Reserve one running app instance per Computer Use session. Require the session ID and the target window ID on each read or action.

## Alternatives

- **Require an initial window ID.** An agent that already knows the bundle ID would have to list windows first. A document closing between discovery and bind would prevent access to the other documents.
- **Bind by display name or PID.** Names vary with localization and can collide. A PID changes on relaunch and macOS can reuse it.
- **Keep one session per window and report new windows.** This saves a listing but still requires a bind per document and lets two sessions compete for Save.
- **Offer app reservations as an opt-in mode.** Keeping window reservations would give the same bind command two meanings. Agents would have to discover the mode and branch on how to address windows, refresh state and handle contention.
- **Keep an optional observation after input.** An agent that skipped the read would have to guess when to look for new windows. A default state reply removes that round trip. The agent can still call `refresh` for a separate read.
- **Read every window after each action.** Repeating all trees costs time and tokens and could return an unrelated document the person just opened.
- **Follow focus.** A person switching documents could redirect the next edit.
- **Reserve all apps for a task.** Different tasks would lose access to unrelated apps. Allowing tasks to overlap would leave the menu conflict unresolved.
- **Reserve a bundle ID.** Two instances can run the same app. A relaunch would also inherit access from the previous process.

## Consequences

The agent can bind by `bundleId` alone. When several instances match, bind returns `ambiguous_app`. The agent can choose an `instanceId` from `computer.getApps()`. A second bind on the same instance returns `app_in_use` without disclosing the session ID or renewing the session.

A session survives document changes. An action on A can report a new window B in the same reply. A refresh can read B immediately. The helper checks the process, window and destination of shared commands before dispatch. A relaunch needs a new bind.

Bind selects every listed window by default. Pass a subset of IDs in `windows` to limit the initial reads or an empty list for summaries alone. All three forms reserve the same running instance. A single capture shows the indicator while the helper reads the selected trees. The reads share a time and size budget. A slow window can return a summary and a read error while the other trees remain usable.

The host and helper require `sessionApi: 8`. Version 5 callers replace `computer.windows` with `computer.getApps`, bind by `bundleId` and read `apps[0].session`. Replace `computer.observe` with `computer.refresh`. Pass `session` and `windowId` to refresh and act. Drop the `observe` option on act. Read `apps[0].windows[].axTree.type` before using the lines. An unchanged tree has no lines. See the [command reference](../rome-node.md#screen-control-on-macos).
