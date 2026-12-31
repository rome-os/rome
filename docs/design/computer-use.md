# Computer Use

## Purpose

**Computer Use lets an agent see and operate a window on the guardian's Mac.** The person at the Mac can see when a window is in use and can end access.

## Concepts

**What does a session hold?** An app **session** reserves one running instance. Windows share the app's menu bar. Sheets and popovers stay with their window. Binding selects all listed windows by default. A **projection** shows one session's windows and the **window state** the helper read on this call. A refresh can read the selection or one named window. An action always names one window.

**Who controls access?** The **device switch** controls remote actions on the Mac. The Rome Mac app needs **macOS permissions** to read the window and send input, and the person grants them in the app. A window call never asks for them. While a session's capture runs, macOS shows a capture indicator. The indicator is only a notice: the person can choose **Stop Sharing** there to hide it, and the agent's calls go on. The indicator and Stop Sharing still need verification on a real Mac. Partly checked.

| Word | What it is |
| --- | --- |
| Session | An exclusive reservation on one running instance of an app. |
| Projection | The app and windows in one session, including each window's selection and any tree or read error from this call. |
| Window state | A window ID, title, focus when known, selection and, for a successful read, a numbered accessibility tree and truncation flag. A read or action can also request a screenshot. |
| Covering window | A window of another process, a system dialog included, that lies above the target window and overlaps it. Not yet true. |
| Device switch | The Mac app's **Let Rome use this Mac** setting. Rome Node hosts offer no window control; their **Allow remote execution** setting (`rome-node execution`) covers commands and files. |
| macOS permissions | Accessibility and Screen Recording grants for the Rome Mac app. Its helper runs as the app's child and uses them. |
| Helper | The native program inside the Mac app that reads windows and sends input, `Contents/MacOS/rome-computer-use`. |
| Stop Sharing | The macOS control that stops the helper's captures and hides the indicator. Calls and sessions go on. |

## Constraints

- **An app session excludes any other binding on the same process.** The helper checks process identity across calls. Two instances of the same app can each have a session. The Mac app can hold eight sessions. An expired session keeps its slot until the helper releases it.
- **Element numbers belong to one window.** The agent uses numbers from that window's latest tree for up to 15 seconds. Switching windows stops the previous capture. Its numbers remain valid for the same window until they expire or a new read replaces them. The helper checks focus again before a menu command such as Save. Uncertain focus blocks the command.
- **The host runs calls one at a time.** Another call cannot insert a step between two steps of the same act. A window call has 45 seconds from arrival at the host. Writing the audit record, waiting for earlier calls, starting the helper, checking permissions and waiting for the window worker all count. If the audit write takes the full 45 seconds, the host answers `request_timeout` and skips the window call. For a list, bind, unbind, observe or refresh, the host reserves three seconds for execution when setting the helper queue deadline. If the worker is still busy, the helper answers `queue_timeout` and the sessions stay open.
- **Background idle release does not hold the host queue.** It uses a 60-second deadline and leaves the host queue once sent so it does not stall other calls. At the host limit a bind waits for a slot within its 45-second deadline.
- **The capture only shows the indicator.** Reading the accessibility tree, sending input, screenshots, waiting for the window to settle and occlusion checks never read the capture's frames and never stop when it ends. A session captures only its selected window until the target changes, the session ends or a capture end stops it. A call on a session whose capture stopped starts it again first, so the indicator shows while the call runs. Tests cover calls that go on after a capture end. The effect on the visible macOS indicator still needs a real Mac check. Partly checked.
- **Only the person at the Mac can turn the device switch on.** Turning it off takes effect without a restart, ends active app sessions and blocks commands and files. See [Rome Node](../rome-node.md#screen-control-on-macos).
- **The helper excludes protected apps.** These include Rome, iPhone Mirroring, System Settings, Keychain Access, known password managers, system security prompts and known terminals. Binding a floating window of a protected app also gives `blocked`. Browsers are ordinary apps. A protected app's covering window shows without a title or tree and refuses input. Not yet true.

## Behavior at the edges

1. **Any caller of the Mac can run window actions.** The device switch and the macOS permissions decide access, as they do for remote execution.
2. **The tools tell the agent how to control windows.** The system prompt only points the agent to the `device:` actions. The description of each `device:computer.*` action says how to use it, and a refusal says what to do next. For the `rome-node` command, `rome-node device describe` and `rome-node help device run` print each action's usage and a guide. The [command reference](../rome-node.md#screen-control-on-macos) gives arguments and examples.
3. **A screenshot goes to a PNG file on the caller's disk.** The helper limits its longest edge to 1568 pixels so the agent can read it directly.
4. **An agent can bind a known app directly.** `computer.bind({bundleId})` returns one entry in `apps`. Keep its `session`. Omit `windows` to select all listed windows, pass `windows: [12]` for just window 12 or pass `windows: []` for summaries alone. Each window keeps its `observed` flag for the session. A second bind gives `app_in_use` without revealing the ID or extending the session.
5. **Discovery lists apps and windows without reading trees.** `computer.getApps()` groups eligible windows by running app. When several instances share a bundle ID, the agent also passes the chosen `instanceId` to bind. Otherwise the helper returns `ambiguous_app`. Discovery has a time limit and can miss windows.
6. **A targeted read or action names a session and a window.** The helper checks that the window belongs to the reserved process. Focus never selects the target. An action in A can report a new window B with `observed: false`. Use `computer.refresh({session, windowId: B})` to read B. Both operations read only their target and return summaries for its siblings. Neither changes the selection.
7. **An act runs its steps in order and reads the result.** The helper waits for about 0.3 seconds of stability, up to five seconds. It shortens the wait to leave time for the tree, window list and any requested screenshot. The reply says whether the target settled. If the read fails, the refusal reports the completed steps so the agent can avoid replaying them.
8. **Closing a document leaves the app session open.** The old window becomes unavailable. The agent can read a reopened document by its new window ID. Unbinding, three idle minutes, process exit or helper shutdown releases the reservation. A relaunch needs a fresh bind.
9. **Stopping a turn leaves its sessions open.** A later turn can use a session ID from an earlier turn or unbind it. The agent releases the session when it is done.
10. **A capture end only hides the indicator.** Stop Sharing, or any other capture end, stops the helper's captures. The call that runs at that moment completes as usual. Every session stays, and the next call on any session starts its capture again, so the indicator comes back. If its window is gone, the next call answers `stale`.
11. **A helper that stops ends its sessions.** If the helper exits, stops on the Mac or misses a hard deadline, the running call answers `interrupted`. Later calls on that host connection's session IDs answer `stale`.
12. **A refusal names its kind and tells the agent what to do.** A lost window, element or session gives `stale`. Revoking a macOS permission ends the sessions. Calls using those IDs return `stale`. A missing grant gives `unavailable` and names the grants when the Mac knows them, and the agent asks the person to choose **Grant access** in the Mac app's Settings → Permissions. A bind still waiting for its reply returns `unavailable` if the grant is missing or `stale` if it has returned. A protected or covered target gives `blocked`. A macOS password prompt gives `blocked` when the host requests a distinct prompt error at connection time. Other hosts receive `unavailable`. Once the person resolves it, the same session can send input again. A locked Mac gives `unavailable`. [Only macOS can lock it](../adrs/other-apps-windows-do-not-lock-computer-use.md): another app's window, at any level and size, does not. The Mac app's **Keep display on** keeps the display from sleeping while nobody is at the Mac. It is off by default. See [Rome Node](../rome-node.md#rome-desktop). A notification banner covers only its visible frame when the helper can read it, and nothing when it cannot. A missing permission, occupied app or disabled device gives `unavailable`. At its limit, a host gets `too_many_sessions` for a new binding. Below that limit, it gets `device_sessions_full` if the helper has no free slots.
13. **A scroll page uses the nearest scroll area's visible extent on the requested axis.** A listed page action on a scroll area runs through accessibility first. If the app rejects the action as unsupported or failed, the helper tries one page of wheel input. An unknown outcome stops the action. The helper checks the requested point or the center of the visible element. A hit without a matching area uses the visible window or popup frame. If accessibility finds no element in the bound window or its popups, or lacks hit testing, a point uses the verified physical window or popup frame. A point or element hit that times out gets one retry. An unsuccessful retry, a missing element hit or unreadable scroll attributes stop the scroll.
14. **The agent answers what covers its window.** Element actions work on the covering tree, and a click at a point inside the window that a covering window holds goes to that window. Keys go only to the target window, and an alert over it refuses them. The Dock, notifications and other system-wide surfaces never cover, and input at a point they hold or under a system screen shield is refused. Another app's window above the normal level, such as an input method's candidate window or a screen tint, never covers, and input under it goes to the target window. The rules for alerts and ordinary covering windows are not yet true.

## What it uses

- **macOS supplies window access and the capture indicator.** The helper reads accessibility elements and uses ScreenCaptureKit to keep the window capture running.
- **Private Window Server functions keep a clicked window in place.** A left click and the first key change on a background app go through SkyLight functions resolved at run time. Without them the helper uses public events, which can raise the window.
- **Rome Node carries window calls over the device connection.** Core keeps no Computer Use state and sends nothing to the Mac when a turn stops.
- **macOS attributes a child process to the app that started it.** The helper's Accessibility, input and Screen Recording checks are Rome's, and System Settings lists Rome. A new process sees a Screen Recording grant that a running one misses.

## Design decisions

### Chosen

- **The session ID determines the projection.** Several agents can share a connection and discover the same window IDs. The host never infers a reservation from either. See [the session ID decision](../adrs/computer-use-scopes-state-by-session-id.md).
- **The caller controls which windows to read together.** `computer.observe({session, windows})` replaces the selection and reads just the additions. An empty array clears it. `computer.refresh({session})` reads the listed members. An incomplete list never removes IDs from the selection. There is no background polling or push. See [selection and fresh reads](../adrs/computer-use-scopes-state-by-session-id.md#selection-and-fresh-reads).
- **One slow read leaves the other windows usable.** Each batch shares a time and size budget across the selected windows. A successful read includes `axTree` and `truncated`. A failed or deferred read has `readError`. The agent can refresh it separately. A summary alone makes no claim about tree changes.
- **Each session tracks changes per selected window.** The first complete tree has revision 1. The Mac still reads the target each time. A `diff` advances the number by one. An `unchanged` reply keeps it and omits the lines. A `full` reply replaces the caller's view. If the numbers disagree or the caller lacks context, refresh with `full: true` before acting. A truncated read has no revision. See [revision handling](../adrs/computer-use-scopes-state-by-session-id.md#changes-since-a-read) and [examples](../rome-node.md#screen-control-on-macos).

- **The agent controls windows with `device:` actions, as it does everything else on a device.** Core keeps no session table or approval cards. The Mac owns the app sessions.
- **How to use a window action is in that action's description.** An agent reads it when it looks for the action, so the system prompt carries none of it. The Mac host still publishes a guide with its action usage for callers of the `rome-node` command.
- **The app owns shared controls and the window identifies the document.** See [the decision and alternatives](../adrs/computer-use-reserves-a-running-app.md). Global surfaces such as the Dock, menu bar extras, Spotlight and Notification Center stay out of reach. Agents open or switch apps through remote execution.

- **The helper runs inside the Mac app as its child.** The app starts it on the first window call with a socket on descriptor 3, and the helper serves that one connection. It exits when the app closes the connection, three minutes after the last session. See [the ADR](../adrs/computer-use-runs-inside-the-mac-app.md).
- **The person grants access in the Mac app.** While a grant is missing, a yellow **Grant access** shows beside the **Let Rome use this Mac** switch in Settings → Permissions, and a yellow warning icon does in the account menu. Either opens the permission guide. Grants never change the switch or **Keep display on**. A window call refuses instead of opening anything on the Mac.
- **A new helper sees a new Screen Recording grant.** A helper that misses a grant that a fresh check sees exits with `restart_required`, and the next call starts another.

- **Only macOS can lock Computer Use.** The helper reads the login session, the login window and system shields. As in Codex Computer Use, another app's window is not a lock. See [the ADR](../adrs/other-apps-windows-do-not-lock-computer-use.md).

### Decided against

- **Routing window calls through a Core tool would duplicate the device command.** A check on the chat, turn or role in that tool could be bypassed through the command. The command also supports binary output for screenshots.
- **Deferring a turn until the Mac becomes available would leave it waiting for an event.** An offline Mac or a missing permission returns a refusal that the agent can handle in the current turn.

- **A session ID can pass between callers.** The host cannot identify the originating chat. The agent's shell runs as Core's Unix user with the instance credentials, so code there can name any chat.
- **Offering window actions only to instance callers would not narrow access.** A caller that may run programs on the Mac can start a local program that drives the helper.

- **Asking the person to approve each chat or app would add a second approval on the Mac.** The device switch and macOS grants express the person's choice for remote access.
- **Admitting local callers by code signature or prompting the caller per app would not block same-user programs.** A signed runtime that runs arbitrary code passes signature checks, and a caller that receives an approval prompt can answer it. Any process of the same macOS user can also edit a user-writable approval file.
- **Checking the device switch inside the helper would add no local boundary.** Any process of the same macOS user can edit a user-writable switch file until the helper and callers run under separate operating-system users.
- **A separate pause after capture ends would require another control to lift it.** Stopping the turn and the device switch stop the agent and hold across later calls.
- **Interrupting the running call at a capture end would make the notice a control.** The calls do not depend on the capture, so the interruption stopped only one call and the next call ran anyway. Stop Sharing hides the indicator and nothing else.

### Accepted limits

- **Every program the Mac app starts has Rome's grants.** That includes a program the agent runs through remote execution, such as `screencapture` or a script that uses Accessibility, outside the session, blocked list and capture indicator. The device switch covers both remote execution and window control. Revoking Rome's grants stops all of them.
- **Any caller of the Mac can send window actions while the device switch is on.** A caller with remote execution can also start programs as the local user.
- **Turning off the device switch does not stop detached local processes.** Signaling a remote command's process group stops ordinary background tasks, not a same-user process that detached into its own session or persisted through `launchd`.
- **Any caller with a session ID can use that session.** One chat can use or unbind a session that another chat opened.
- **A screenshot can remain in the agent's files and trace.** It has the same lifetime as other tool output.
- **A screenshot shows the windows that cover the target window.** Protected apps' windows stay out, except macOS's own prompts, which show secure fields without their content. Not yet true.
- **The agent can work in a window that another app hides from the person.** A full-screen tint or a third-party app that imitates a lock screen does not stop it. The device switch and stopping the turn do.
- **macOS ignores synthetic input in password fields, Keychain prompts and authorization prompts.** The agent sees such a window and asks the person to answer it. Not yet true.
- **Stop Sharing does not stop the agent.** The running call completes, and the next call from any caller starts the capture again. Stopping the turn and the device switch stop the agent.
- **A stopped turn leaves its sessions open for up to three minutes.** The capture indicator can stay on meanwhile.
- **An agent in a browser can reach Rome's own pages.** The person may be signed in there.
- **The helper counts its queue and execution budgets from frame receipt, not from host send.** Delay before the helper reads the frame sits outside the helper's clock.
- **Permission changes between polls can go unnoticed until the next check.** Opening the permission guide has no hard cancellation once started.
- **Accessibility is one grant for two features.** Turning it off for Rome stops both Computer Use and sending selected text.
