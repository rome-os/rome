# Computer Use

## Purpose

**Computer Use lets an agent see and operate a window on the guardian's Mac.** The person at the Mac can see when a window is in use and can end access.

## Concepts

**What does a chat hold?** A **session** gives the chat access to one window and the app's menu bar, menus, popovers, sheets and alerts. An **observation** shows the window as a numbered accessibility tree. The agent can ask for a screenshot or send steps that act on what it sees.

**Who controls access?** The **device switch** controls remote actions on the Mac. The helper needs **macOS permissions** to read the window and send input. While it holds a window, macOS shows a capture indicator. The person can choose **Stop Sharing** there. The indicator and Stop Sharing still need verification on a real Mac. Partly checked.

| Word | What it is |
| --- | --- |
| Session | One window that a caller holds until release, expiry or interruption. |
| Observation | The window's accessibility text, one line per element, with an optional screenshot. |
| Device switch | The Mac app's **Computer use** setting or the host Web UI's **Allow remote execution** setting. |
| macOS permissions | Accessibility and Screen Recording grants for the helper. |
| Stop Sharing | The macOS control that ends capture and releases every session. |

## Constraints

- **One window belongs to at most one session.** A chat can hold several windows, and other chats can work on different windows at the same time.
- **The host runs calls one at a time.** Another call cannot insert a step between two steps of the same act.
- **Reading a window or sending input requires a running capture of that window.** Each session keeps its own capture running until it ends. Tests cover the capture requirement. The effect on the visible macOS indicator still needs a real Mac check. Partly checked.
- **Only the person at the Mac can change the device switch.** Turning it off blocks remote window control and remote execution until the person turns it on.
- **The helper excludes protected targets.** These include Rome, its helper and instance pages, iPhone Mirroring, Privacy & Security settings, Keychain Access, known password managers, system security prompts and known terminals.

## Behavior at the edges

1. **Window actions run only from a Rome instance.** Rome Node shows the window commands to callers configured with `auth --server`. Any chat of that instance can hold a session, including a member's chat.
2. **The device actions in Core direct agents to the Rome Node command for window control.** The [command reference](../rome-node.md#screen-control-on-macos) gives arguments and examples.
3. **A screenshot goes to a PNG file through binary output.** The helper limits its longest edge to 1568 pixels so the agent can read it directly.
5. **Listing windows distinguishes free windows, this chat's windows and other callers' windows.** Binding the same window twice from one chat returns the same session.
6. **A caller can use only its own sessions.** An attempt to use another chat's session ID returns `stale`. With no chat ID, calls from one instance share one caller.
7. **An act runs its steps in order and can end with an observation.** The helper waits for about 0.3 seconds of stability, up to five seconds. The result says whether the window settled.
8. **Unbinding releases the window.** In Rome Node and the Rome Mac app, a session also expires after three minutes without a bind, observe or act on it.
9. **Stopping a turn releases that chat's sessions.** After a turn finishes normally, a later turn of the same chat can use its session ID. Unbind the window when done.
10. **A capture end interrupts the running call.** Stop Sharing releases the helper's sessions. The running call answers `interrupted`. Later calls on released session IDs answer `stale`. A hard helper timeout gives the running call the same refusal and releases the windows on that host connection.
11. **A refusal names its kind and tells the agent what to do.** A lost window, element or session gives `stale`. A protected or covered target gives `blocked`. A missing permission, occupied window or disabled device gives `unavailable`.

## What it uses

- **macOS supplies window access and the capture indicator.** The helper reads accessibility elements and uses ScreenCaptureKit to keep the window capture running.
- **Rome Node carries window calls over the device connection.** Core sets the chat ID for the caller and asks the Mac to release that chat's sessions when the person stops its turn.

## Design decisions

### Chosen

- **The agent uses the same Rome Node command for window control as for other device actions.** Its shell can run that command directly. Core keeps no session table or approval cards. The Mac owns the window sessions.

- **One helper serves a macOS user.** The Mac app and Rome Node share a verified copy. Only a higher build replaces it, so starting an older host preserves the installed build.
- **The host starts the helper on demand.** It uses `launchctl kickstart`. The helper exits once idle, so an unused host can stay connected without keeping the helper running.
- **The helper checks the local user's identity.** Its socket directory belongs to that user with mode 0700, and the helper checks the peer's user ID.

### Decided against

- **Routing window calls through a Core tool would duplicate the device command.** A check on the chat, turn or role in that tool could be bypassed through the command. The command also supports binary output for screenshots.
- **Deferring a turn until the Mac becomes available would leave it waiting for an event.** An offline Mac or a missing permission returns a refusal that the agent can handle in the current turn.

- **Asking the person to approve each chat or app would add a second approval on the Mac.** The device switch and macOS grants express the person's choice for remote access.
- **A separate pause after capture ends would require another control to lift it.** Stop Sharing ends current sessions. The device switch holds across later calls.

### Accepted limits

- **Any program running as the same macOS user can drive the helper.** Its reach includes every accessible window outside the blocked list.
- **Anyone with the instance credentials can use Computer Use while the device switch is on.** That reach includes window calls and local programs started through remote execution.
- **The agent and Core share the same Unix user and instance credentials.** Chat ownership separates ordinary callers but cannot authenticate a chat against other code inside the instance.
- **A screenshot can remain in the agent's files and trace.** It has the same lifetime as other tool output.
