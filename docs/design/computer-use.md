# Computer Use

## Purpose

**Computer Use lets an agent see and operate a window on the guardian's Mac.** The person at the Mac can see when a window is in use and can end access.

## Concepts

**What does a chat hold?** A **session** gives the chat access to one window and the app's menu bar, menus, popovers, sheets and alerts. An **observation** shows the window as a numbered accessibility tree. The agent can ask for a screenshot or send steps that act on what it sees.

**Who controls access?** The **device switch** controls remote actions on the Mac. The helper needs **macOS permissions** to read the window and send input. While a session's capture runs, macOS shows a capture indicator. The person can choose **Stop Sharing** there to stop the call that runs at that moment. The indicator and Stop Sharing still need verification on a real Mac. Partly checked.

| Word | What it is |
| --- | --- |
| Session | One window that a caller holds until release, expiry or the helper's exit. |
| Observation | The window's accessibility text, one line per element, with an optional screenshot. |
| Device switch | The Mac app's **Computer use** setting or the host Web UI's **Allow remote execution** setting. |
| macOS permissions | Accessibility and Screen Recording grants for the helper. |
| Stop Sharing | The macOS control that stops the helper's captures. Every session stays. |

## Constraints

- **One window belongs to at most one session.** Each chat can hold up to eight windows. Other chats can use different windows on the same Mac. The shared helper has 32 slots across all hosts. An expired session keeps its slot until the helper releases the window.
- **The host runs calls one at a time.** Another call cannot insert a step between two steps of the same act.
- **Reading a window or sending input requires a running capture of that window.** Each session keeps its own capture running until the session ends or a capture end stops it. The next call on the session starts the capture again before it reads or acts. Tests cover the capture requirement. The effect on the visible macOS indicator still needs a real Mac check. Partly checked.
- **Only the person at the Mac can change the device switch.** Turning it off blocks remote window control and remote execution until the person turns it on.
- **The helper excludes protected apps.** These include Rome, its helper, iPhone Mirroring, Privacy & Security settings, Keychain Access, known password managers, system security prompts and known terminals. Binding a floating window of a protected app also gives `blocked`. Browsers are ordinary apps.

## Behavior at the edges

1. **Window actions run only from a Rome instance.** The Rome Node caller daemon offers the window commands only when the credential it uses comes from `auth --server`. The CLI, the JavaScript client and `device describe` all go through that daemon. Any chat of that instance can hold a session, including a member's chat.
2. **The device actions in Core direct agents to the Rome Node command for window control.** The [command reference](../rome-node.md#screen-control-on-macos) gives arguments and examples.
3. **A screenshot goes to a PNG file through binary output.** The helper limits its longest edge to 1568 pixels so the agent can read it directly.
5. **Listing windows distinguishes free windows, this chat's windows and other callers' windows.** Binding a window the chat already holds returns the same session, even at the chat or Mac limit.
6. **A caller can use only its own sessions.** An attempt to use another chat's session ID returns `stale`. With no chat ID, calls from one instance share one caller.
7. **An act runs its steps in order and can end with an observation.** The helper waits for about 0.3 seconds of stability, up to five seconds. The result says whether the window settled.
8. **Unbinding releases the window.** In Rome Node and the Rome Mac app, a session also expires after three minutes without a bind, observe or act on it.
9. **Stopping a turn leaves the chat's sessions open.** A later turn of the same chat can use a session ID from an earlier turn or unbind it. The agent unbinds a window when it is done.
10. **A capture end interrupts only the running call.** Stop Sharing, or any other capture end, stops the helper's captures. The call that the helper has taken from its queue at that moment answers `interrupted` with the code `capture_ended`. Every session stays, and the next call on any session starts its capture again, so the indicator comes back. A session that was idle gets no refusal. If its window is gone, the next call answers `stale`.
11. **A helper that stops ends its sessions.** If the helper exits, stops on the Mac or misses a hard deadline, the running call answers `interrupted`. Later calls on that host connection's session IDs answer `stale`.
12. **A refusal names its kind and tells the agent what to do.** A lost window, element or session gives `stale`. A protected or covered target gives `blocked`. A macOS password prompt also gives `blocked` until the person resolves it. A locked Mac gives `unavailable`. A notification banner covers only its visible frame when the helper can read it. A missing permission, occupied window or disabled device gives `unavailable`. At eight sessions, a chat that requests a new binding gets `too_many_sessions` and can unbind one of its windows. If all 32 slots are occupied, a chat below its limit gets `device_sessions_full` for a new binding and can try again later.
13. **A scroll page uses the nearest scroll area's visible extent on the requested axis.** Performing a listed page action on a scroll area sends one page in the named direction. The helper checks the requested point or the center of the visible element. A hit without a matching area uses the visible window or popup frame. If accessibility reports no element or lacks hit testing, a point uses the verified physical window or popup frame. A point hit that times out gets one retry. An unsuccessful retry, a missing element hit or unreadable scroll attributes stop the scroll.

## What it uses

- **macOS supplies window access and the capture indicator.** The helper reads accessibility elements and uses ScreenCaptureKit to keep the window capture running.
- **Rome Node carries window calls over the device connection.** Core sets the chat ID for the caller. It keeps no Computer Use state and sends nothing to the Mac when a turn stops.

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
- **A separate pause after capture ends would require another control to lift it.** Stop Sharing stops the call that runs at that moment. Stopping the turn and the device switch hold across later calls.

### Accepted limits

- **Any program running as the same macOS user can drive the helper.** Its reach includes every accessible window outside the blocked list.
- **Anyone with the instance credentials can use Computer Use while the device switch is on.** That reach includes window calls and local programs started through remote execution.
- **The agent and Core share the same Unix user and instance credentials.** Chat ownership separates ordinary callers but cannot authenticate a chat against other code inside the instance.
- **A screenshot can remain in the agent's files and trace.** It has the same lifetime as other tool output.
- **Stop Sharing does not hold.** The next call from any chat starts the capture again. Stopping the turn and the device switch hold.
- **A stopped turn leaves its sessions open for up to three minutes.** The capture indicator can stay on meanwhile. Another chat that wants the same window gets `unavailable` until then.
- **An agent in a browser can reach Rome's own pages.** The person may be signed in there.
