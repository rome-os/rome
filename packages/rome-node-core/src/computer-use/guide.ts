/**
 * How a caller works Window Control. `system.info` publishes the usage per action and the guide
 * on the `computer_use` capability, so `rome-node device describe` returns them, and
 * `rome-node help device run` prints the same text.
 */
export const COMPUTER_USE_USAGE = {
  "computer.getApps": "{application?}. List running apps and eligible window IDs. No trees.",
  "computer.bind":
    "{bundleId, instanceId?, windows?}. Reserve the app. All windows include axTree unless you select IDs with windows.",
  "computer.unbind": "{session}. Release the session when done.",
  "computer.get":
    "{windowId, session?, element?, screenshot?}. Read the Accessibility tree, optionally rooted at an element ref. " +
    "Use numbers from the latest tree for that target. " +
    "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
  "computer.act":
    "{windowId, action, ...fields, session?, screenshot?}. For a batch pass steps instead of action. Run 1–32 steps in order. Each step has a type: click {element} or {x,y}, " +
    "set_value {element,value}, perform {element,action}, type_text {text}, key_press {key} (e.g. cmd+s), " +
    "scroll {direction,pages,element} or {direction,pages,x,y}, drag {x,y,toX,toY}. " +
    "Use perform only for an action listed on the observed element. " +
    "Use element to read a subtree. Screenshots require --output FILE. " +
    "When the window is occluded or an action outcome is unknown, call computer.get before deciding what to do next.",
} as const;

export const COMPUTER_USE_GUIDE = `Call computer.getApps to choose a bundleId and windowId. If you know the bundleId, bind directly. Include instanceId if several instances match. computer.bind returns a session and all eligible windows. Each has an axTree by default. Use windows: [12] for just one tree or windows: [] for summaries only.
Use computer.act or computer.get with windowId. Both return the target tree and sibling summaries. Focus never selects a target. Use the latest element numbers for that window. They expire after 15 seconds. Call computer.get for a new window or a fresh tree. A single perform action uses name for the AX action. For a batch use {type:"perform",element,action}.
An app_in_use refusal means the app is reserved. Wait or choose another app.
Stopping a turn does not end its sessions, so a later turn can reuse a session ID. Pass session explicitly to pin a call or use it from another caller. Call computer.unbind when done. Sessions also end after 3 minutes idle.
For a screenshot, pass "screenshot":true to get or act and add --output <file>.png to the command. Read the PNG from that file.
For example, substitute the actual IDs and bundle:
  rome-node device run <device-id> computer.getApps
  rome-node device run <device-id> computer.bind --args '{"bundleId":"com.example.Editor","windows":[9]}'
  rome-node device run <device-id> computer.act --args '{"windowId":9,"action":"click","element":3}'
  rome-node device run <device-id> computer.get --args '{"windowId":12,"screenshot":true}' --output window.png
  rome-node device run <device-id> computer.unbind --args '{"session":"s1"}'
Here the click reports window 12. computer.get reads that window in the same session.
Follow the refusal message and check details.code.
  interrupted  The helper exited or timed out during this call, and the turn goes on. The session is gone: decide whether to continue in chat or bind again. If input may have run, check the window before sending more.
  stale        Call computer.get again for a current element. If a window closed, target another in the same app session. Bind again if the session expired.
  blocked      Choose an allowed window or ask the person to clear the obstruction named in the message.
  unavailable  Follow the message and continue in chat.
After action_outcome_unknown, call computer.get before deciding whether to send more input.
For needs_system_permission, ask the person to open the Rome app on the Mac and choose Grant access next to Let Rome use this Mac in the account menu, and name the permissions in error.details.missing when it lists them. Do not show a connect_service card or ask for an external computer_use connection.`;
