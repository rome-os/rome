/**
 * How a caller works Window Control. `system.info` publishes the usage per action and the guide
 * on the `computer_use` capability, so `rome-node device describe` returns them, and
 * `rome-node help device run` prints the same text.
 */
export const COMPUTER_USE_USAGE = {
  "computer.getApps":
    "{application?}. List app names, bundle IDs and eligible windows. No sessions or trees.",
  "computer.bind":
    "{bundleId, instanceId?, windows?}. Reserve one running app. Read apps[0].session and apps[0].windows. Pass windows to select initial trees.",
  "computer.unbind": "{session}. Release the session when done.",
  "computer.observe":
    "{session, windows}. Replace the selected window IDs and read only additions. Pass [] for summaries only. No background updates.",
  "computer.refresh":
    "{session, full?} reads selected windows. With {session, windowId, full?, element?, screenshot?} read the Accessibility tree, optionally rooted at an element ref. Pass full: true to get all available lines. " +
    "Use numbers from the latest tree for that target. " +
    "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
  "computer.act":
    "{session, windowId, action, ...fields, screenshot?}. For a batch pass steps instead of action. Run 1–32 steps in order. Each step has a type: click {element} or {x,y}, " +
    "set_value {element,value}, perform {element,action}, type_text {text}, key_press {key} (e.g. cmd+s), " +
    "scroll {direction,pages,element} or {direction,pages,x,y}, drag {x,y,toX,toY}. " +
    "Use perform only for an action listed on the observed element. " +
    "With action, element targets the action. With steps, a top-level element selects the subtree to read afterward. Screenshots require --output FILE. " +
    "When the window is occluded or an action outcome is unknown, call computer.refresh before deciding what to do next.",
} as const;

export const COMPUTER_USE_GUIDE = `Call computer.getApps to choose a bundleId and windowId. If you know the bundleId, bind directly. Include instanceId if several instances match. Read apps[0].session from computer.bind and keep it for every call on that app. apps[0].windows lists windowId, title and observed. By default bind selects all listed windows. Use windows: [12] for just one tree or windows: [] for summaries only.
Use computer.act or computer.refresh with session and windowId. Both read only that target and list sibling windows. A new window appears with observed: false. Reading it once leaves the selection unchanged. Focus never selects a target. Use the latest element numbers for that window. They expire after 15 seconds. Call computer.refresh for a new window or a fresh tree. A single perform action uses name for the AX action. For a batch use {type:"perform",element,action}.
The observed flag records the current selection. Replace it with computer.observe. Call computer.refresh with just session to read that selection and list windows. A window without axTree has only a summary. One-time reads of unselected windows, subtrees and truncated reads return full lines without a revision.
For each selected window the session tracks axTree.revision automatically. A full tree replaces your view. A diff must follow your revision by one. It marks changes with ~ and additions with +. Plain lines show ancestors and the next sibling after an insertion. Sibling IDs line up. Drop Removed element IDs. An unchanged tree has no lines and must match your revision. If either check fails or you lost context, call computer.refresh with full: true before acting.
An app_in_use refusal means the app is reserved. Reuse its session ID if you have it, or wait for release.
Stopping a turn does not end its sessions, so a later turn can reuse a session ID. Call computer.unbind when done. Sessions also end after 3 minutes idle.
For a screenshot, pass "screenshot":true to a targeted refresh or act and add --output <file>.png to the command. Read the PNG from that file.
For example, substitute the actual IDs and bundle:
  rome-node device run <device-id> computer.getApps
  rome-node device run <device-id> computer.bind --args '{"bundleId":"com.example.Editor","windows":[9]}'
  rome-node device run <device-id> computer.act --args '{"session":"s1","windowId":9,"action":"click","element":3}'
  rome-node device run <device-id> computer.refresh --args '{"session":"s1","windowId":12,"screenshot":true}' --output window.png
  rome-node device run <device-id> computer.observe --args '{"session":"s1","windows":[9,12]}'
  rome-node device run <device-id> computer.refresh --args '{"session":"s1"}'
  rome-node device run <device-id> computer.unbind --args '{"session":"s1"}'

Here the click reports window 12. The targeted refresh reads it once. Observe adds it to the selection. The last refresh reads both windows.
Follow the refusal message and check details.code.
  interrupted  The helper exited or timed out during this call, and the turn goes on. The session is gone: decide whether to continue in chat or bind again. If input may have run, check the window before sending more.
  stale        Call computer.refresh again for a current element. If a window closed, target another in the same app session. Bind again if the session expired.
  blocked      Choose an allowed window or ask the person to clear the obstruction named in the message.
  unavailable  Follow the message and continue in chat.
After action_outcome_unknown, call computer.refresh with full: true before deciding whether to send more input. SwiftUI buttons that rebuild their view return it even when the press landed, so check the state before you retry. For a fast run of such buttons, click {x,y} instead.
After exec launches an app or opens a URL, if bind returns only a toolbar or empty groups, wait briefly and call computer.refresh with full: true.
For a field in a web page, click it, send key_press cmd+a to replace existing text, then type_text. Use set_value mainly for native desktop controls.
For needs_system_permission, ask the person to open the Rome app on the Mac and choose Grant access next to Let Rome use this Mac in the account menu, and name the permissions in error.details.missing when it lists them. Do not show a connect_service card or ask for an external computer_use connection.`;
