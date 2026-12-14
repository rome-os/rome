# Computer Use reserves a running app and addresses each window

- **Status**: Accepted
- **Date**: 2026-12-15
- **Design**: [Computer Use](../design/computer-use.md)

## Context

A click in a chat can open a document in another window. The person at the Mac can open a different document at the same time. Seeing a window appear tells Rome neither who opened it nor where the next edit belongs.

The documents share a menu bar, keyboard focus and app-wide dialogs. Two agents with separate window reservations can both see Save, even though only one document would receive it. Closing a document can also leave the app running.

## Decision

One Computer Use session reserves a running app instance through a window the agent chooses. Each read and action names its target window, and the helper checks the process identity, window and destination of shared commands before dispatch.

## Alternatives

- **Keep one session per window and report new windows.** This saves a listing but still requires a bind per document and lets two sessions compete for Save.
- **Bind new windows automatically.** A window that the person opened could expose an unrelated document to the agent.
- **Follow focus.** A person switching documents could redirect the next edit.
- **Reserve all apps for a task.** Different tasks would lose access to unrelated apps. Allowing tasks to overlap would leave the menu conflict unresolved.
- **Reserve a bundle ID.** Two instances can run the same app. A relaunch would also inherit access from the previous process.

## Consequences

A single reservation survives document changes. The agent gets short window summaries on each state read and chooses which document to inspect. Focus alone never selects a document. Switching targets drops the previous capture and element references.

Different apps can have sessions at the same time. Two app sessions cannot split one instance. Legacy window sessions keep their original scope and exclude an app reservation on that instance. A reservation coordinates callers who bind an app. Anyone with the session ID can still use it.
