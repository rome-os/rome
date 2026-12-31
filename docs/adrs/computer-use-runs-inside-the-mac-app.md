# Computer Use runs inside the Mac app

- **Status**: Accepted
- **Date**: 2026-12-10
- **Supersedes**: [The Mac helper decides Computer Use access](the-mac-helper-decides-computer-use-access.md) for the helper's identity, its launch and the grants.
- **Design**: [Computer Use](../design/computer-use.md)

## Context

macOS grants Accessibility and Screen Recording to an app by its code signature. It checks each process against one app: a program that LaunchServices or launchd starts counts as its own app, and a process that another app starts counts as that app.

The window helper was its own app, `Rome Computer Use.app`. The Mac app and `rome-node` each carried a copy, copied it to `~/.rome-computer-use`, and started it as a launch agent. That gave the person two Rome entries in System Settings, a background item that macOS listed under the signing certificate's personal name, a notification when it first ran, and a permission guide that a window call could open on the Mac with no context.

A test on macOS 27.0 with an Electron app that starts a Swift program as a child showed:
- the child's responsible process is the app, and System Settings lists the app
- the program has no grants of its own: started from another app, it has that app's grants
- a new child sees a Screen Recording grant without restarting the app, while a running process keeps its stale answer
- `tccutil reset` works without administrator rights while LaunchServices still knows the bundle

## Decision

The window helper is a program inside the Rome Mac app, `Contents/MacOS/rome-computer-use`, which the app starts as its own child with a socket on descriptor 3, so the grants belong to Rome. The person grants them in the app, and a window call only refuses.

## Alternatives

- **Keep the helper as its own app, registered with `SMAppService`.** Rejected because macOS counts a launchd process as its own app, so its grants stay separate from Rome's, and macOS still lists a background item.
- **Load the window code into the Electron main process.** Rejected because a crash or a slow capture would take the whole app with it, and the Swift code would need a Node binding.
- **Start the remote-execution programs with responsibility disclaimed, so they do not get Rome's grants.** Rejected because those programs then lose Rome's Files and Folders, Automation and Local Network grants, which remote execution relies on.

## Consequences

- The helper uses no launch agent, no `SMAppService` and no copy. `rome-node` hosts no window control, and still calls `computer.*` on a Mac that runs the app.
- The app checks no grant before the person turns Computer Use on, because a check on macOS 26 lists the app in System Settings. A window call before that, or with a grant missing, asks the agent to send the person to **Grant access** in Settings → Permissions.
- A helper that misses a Screen Recording grant that a new process sees exits with `restart_required`, and the next call starts another helper.
- Every program the app starts has Rome's grants, including a program the agent runs through remote execution. Such a program can record the screen or use Accessibility outside a window session. The device switch covers both, and the person accepts that when they grant Rome.
- Accessibility is one grant for Computer Use and sending selected text.
- A person upgrading grants Rome Screen Recording, and Accessibility if they never sent selected text. The app removes the old helper, its launch agent and its grants on first start, and keeps the person's earlier choice. The old background item stays listed until the person resets background items, which needs an administrator.
- Development builds can use Computer Use: the grants go to the development Electron app that starts the helper.
- The helper needs macOS 14, so on macOS 13 and on Intel Macs the app reports Computer Use off.
