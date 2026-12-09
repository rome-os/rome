# Computer Use

## Purpose

**Computer Use lets an agent see and operate a window on the guardian's Mac.** The person at the Mac can see when a window is in use and can end access.

## Concepts

**What does a session hold?** A **session** gives access to one window and the app's menu bar, menus, popovers, sheets and alerts. An **observation** shows the window as a numbered accessibility tree. The agent can ask for a screenshot or send steps that act on what it sees.

**Who controls access?** The **device switch** controls remote actions on the Mac. The helper needs **macOS permissions** to read the window and send input. While a session's capture runs, macOS shows a capture indicator. The indicator is only a notice: the person can choose **Stop Sharing** there to hide it, and the agent's calls go on. The indicator and Stop Sharing still need verification on a real Mac. Partly checked.

| Word | What it is |
| --- | --- |
| Session | Access to one bound window until release, expiry or the helper's exit. |
| Observation | The window's accessibility text, one line per element, with an optional screenshot. |
| Device switch | The Mac app's **Computer use** setting or the host Web UI's **Allow remote execution** setting. |
| macOS permissions | Accessibility and Screen Recording grants for the helper. |
| Stop Sharing | The macOS control that stops the helper's captures and hides the indicator. Calls and sessions go on. |

## Constraints

- **One window belongs to at most one session.** Each host can hold eight sessions. The shared helper can hold 32 across all hosts. An expired session keeps its slot until the helper releases the window.
- **The host runs calls one at a time.** Another call cannot insert a step between two steps of the same act. A window call has 45 seconds from arrival at the host. Writing the audit record, waiting for earlier calls, starting the helper, checking permissions and waiting for the window worker all count. If the audit write takes the full 45 seconds, the host answers `request_timeout` and skips the window call. For a list, bind, unbind or observation, the host reserves three seconds for execution when setting the helper queue deadline. If the worker is still busy, the helper answers `queue_timeout` and the sessions stay open.
- **The capture only shows the indicator.** Reading the accessibility tree, sending input, screenshots, waiting for the window to settle and occlusion checks never read the capture's frames and never stop when it ends. Each session keeps its own capture running until the session ends or a capture end stops it. A call on a session whose capture stopped starts it again first, so the indicator shows while the call runs. Tests cover calls that go on after a capture end. The effect on the visible macOS indicator still needs a real Mac check. Partly checked.
- **Only the person at the Mac can change the device switch.** Turning it off blocks remote window control and remote execution until the person turns it on.
- **The helper excludes protected apps.** These include Rome, its helper, iPhone Mirroring, Privacy & Security settings, Keychain Access, known password managers, system security prompts and known terminals. Binding a floating window of a protected app also gives `blocked`. Browsers are ordinary apps.

## Behavior at the edges

1. **Any caller of the Mac can run window actions.** The device switch and the macOS permissions decide access, as they do for remote execution.
2. **The Mac tells the agent how to control its windows.** The system prompt only points the agent to `rome-node device describe`. The host's reply carries each window action's usage and a guide to sessions, screenshots, refusals and permissions, and `rome-node help device run` prints the same text. The [command reference](../rome-node.md#screen-control-on-macos) gives arguments and examples.
3. **A screenshot goes to a PNG file through binary output.** The helper limits its longest edge to 1568 pixels so the agent can read it directly.
5. **Listing windows shows the eligible windows.** Binding a window that has a session returns that session, even at either limit. With no sessions open, each listing keeps the host connected to the helper for another three minutes.
6. **A session belongs to no caller.** Any caller with its ID can use it.
7. **An act runs its steps in order and can end with an observation.** The helper waits for about 0.3 seconds of stability, up to five seconds. It shortens the wait to leave time for the observation. The result says whether the window settled. If the observation runs out of time, the refusal includes the number of completed steps.
8. **Unbinding releases the window.** In Rome Node and the Rome Mac app, a session also expires after three minutes without a bind, observe or act on it.
9. **Stopping a turn leaves its sessions open.** A later turn can use a session ID from an earlier turn or unbind it. The agent unbinds a window when it is done.
10. **A capture end only hides the indicator.** Stop Sharing, or any other capture end, stops the helper's captures. The call that runs at that moment completes as usual. Every session stays, and the next call on any session starts its capture again, so the indicator comes back. If its window is gone, the next call answers `stale`.
11. **A helper that stops ends its sessions.** If the helper exits, stops on the Mac or misses a hard deadline, the running call answers `interrupted`. Later calls on that host connection's session IDs answer `stale`.
12. **A refusal names its kind and tells the agent what to do.** A lost window, element or session gives `stale`. Revoking a macOS permission ends the sessions. Calls using those IDs return `stale` without reopening the permission guide. A bind still waiting for its reply returns `unavailable` if the grant is missing or `stale` if it has returned. A protected or covered target gives `blocked`. A macOS password prompt gives `blocked` when the host requests a distinct prompt error at connection time. Other hosts receive `unavailable`. Once the person resolves it, the same session can send input again. A locked Mac gives `unavailable`. A notification banner covers only its visible frame when the helper can read it. A missing permission, occupied window or disabled device gives `unavailable`. At its limit, a host gets `too_many_sessions` for a new binding. Below that limit, it gets `device_sessions_full` if the helper has no free slots.
13. **A scroll page uses the nearest scroll area's visible extent on the requested axis.** A listed page action on a scroll area runs through accessibility first. If the app rejects the action as unsupported or failed, the helper tries one page of wheel input. An unknown outcome stops the action. The helper checks the requested point or the center of the visible element. A hit without a matching area uses the visible window or popup frame. If accessibility finds no element in the bound window or its popups, or lacks hit testing, a point uses the verified physical window or popup frame. A point or element hit that times out gets one retry. An unsuccessful retry, a missing element hit or unreadable scroll attributes stop the scroll.

## What it uses

- **macOS supplies window access and the capture indicator.** The helper reads accessibility elements and uses ScreenCaptureKit to keep the window capture running.
- **Rome Node carries window calls over the device connection.** Core keeps no Computer Use state and sends nothing to the Mac when a turn stops.

## Design decisions

### Chosen

- **The agent uses the same Rome Node command for window control as for other device actions.** Its shell can run that command directly. Core keeps no session table or approval cards. The Mac owns the window sessions.

- **One helper serves a macOS user.** The Mac app and Rome Node share a verified copy. Only a higher build replaces it, so starting an older host preserves the installed build.
- **The host starts the helper on demand.** It uses `launchctl kickstart`. The helper exits once idle, so an unused host can stay connected without keeping the helper running.
- **The helper checks the local user's identity.** Its socket directory belongs to that user with mode 0700, and the helper checks the peer's user ID.

### Decided against

- **Routing window calls through a Core tool would duplicate the device command.** A check on the chat, turn or role in that tool could be bypassed through the command. The command also supports binary output for screenshots.
- **Deferring a turn until the Mac becomes available would leave it waiting for an event.** An offline Mac or a missing permission returns a refusal that the agent can handle in the current turn.

- **Tying a session to the chat that bound it would not separate chats.** The agent's shell runs as Core's Unix user with the instance credentials, so code there can name any chat. A window session therefore carries no owner.
- **Offering window actions only to instance callers would not narrow access.** A caller that may run programs on the Mac can start a local program that drives the helper.

- **Asking the person to approve each chat or app would add a second approval on the Mac.** The device switch and macOS grants express the person's choice for remote access.
- **A separate pause after capture ends would require another control to lift it.** Stopping the turn and the device switch stop the agent and hold across later calls.
- **Interrupting the running call at a capture end would make the notice a control.** The calls do not depend on the capture, so the interruption stopped only one call and the next call ran anyway. Stop Sharing hides the indicator and nothing else.

### Accepted limits

- **Any program running as the same macOS user can drive the helper.** Its reach includes every accessible window outside the blocked list.
- **Any caller of the Mac can use Computer Use while the device switch is on.** That reach includes window calls and local programs started through remote execution.
- **Any caller with a session ID can use that session.** One chat can use or unbind a session that another chat opened.
- **A screenshot can remain in the agent's files and trace.** It has the same lifetime as other tool output.
- **Stop Sharing does not stop the agent.** The running call completes, and the next call from any caller starts the capture again. Stopping the turn and the device switch stop the agent.
- **A stopped turn leaves its sessions open for up to three minutes.** The capture indicator can stay on meanwhile.
- **An agent in a browser can reach Rome's own pages.** The person may be signed in there.
