/**
 * How a caller works Window Control. `system.info` publishes the usage per action and the guide
 * on the `computer_use` capability, so `rome-node device describe` returns them, and
 * `rome-node help device run` prints the same text.
 */
export const COMPUTER_USE_USAGE = {
  "computer.windows": "{application?}. List windows, optionally filtered by application.",
  "computer.bind":
    "{window, scope?}. Use scope 'app' to reserve the running app and read the chosen window. Omit scope for a legacy window session.",
  "computer.unbind": "{session}. Release the session when done.",
  "computer.observe":
    "{session, window?, element?, screenshot?}. App sessions require window. Read the Accessibility tree, optionally rooted at an element ref. " +
    "Use numbers from the latest tree for that target. " +
    "screenshot: true requires binary output (rome-node device run --output FILE) and returns the PNG, at most 1568 pixels on its longest edge.",
  "computer.act":
    "{session, window?, steps, observe?}. App sessions require window and observe by default. Run 1–32 steps in order. Each step has a type: click {element} or {x,y}, " +
    "set_value {element,value}, perform {element,action}, type_text {text}, key_press {key} (e.g. cmd+s), " +
    "scroll {direction,pages,element} or {direction,pages,x,y}, drag {x,y,toX,toY}. " +
    "Use perform only for an action listed on the observed element. " +
    "Set observe to true or {element?,screenshot?} to read the settled window. Screenshots require --output FILE. " +
    "When the window is occluded or an action outcome is unknown, observe before deciding what to do next.",
} as const;

export const COMPUTER_USE_GUIDE = `Run computer.windows and choose a window. If device describe lists "app" in sessionScopes, bind with scope "app" and the window ID. Pass that session and an explicit window ID to every observe and act. Bind and act return the target tree and a compact list of the app's windows. Focus never selects a target. Observe to refresh late windows or get fresh element numbers after switching targets or waiting 15 seconds.
An app_in_use refusal means the app is reserved. Wait or choose another app. For a legacy session omit scope at bind and omit window on observe and act. Binding a window again returns its session in this legacy mode.
Stopping a turn does not end its sessions, so a later turn can reuse a session ID from an earlier turn. Call computer.unbind with the session when done. Sessions also end after 3 minutes idle.
To see a screenshot, pass "screenshot":true to observe and add --output <file>.png to the command. Read the PNG from that file.
For example, with window 9, session s1 and element 3 from the tree (substitute the actual IDs):
  rome-node device run <device-id> computer.bind --args '{"window":9,"scope":"app"}'
  rome-node device run <device-id> computer.act --args '{"session":"s1","window":9,"steps":[{"type":"click","element":3}]}'
  rome-node device run <device-id> computer.observe --args '{"session":"s1","window":12,"screenshot":true}' --output window.png
  rome-node device run <device-id> computer.unbind --args '{"session":"s1"}'
Here the click reports window 12. Observe reads that window in the same session.
Follow the refusal message and check details.code.
  interrupted  The helper exited or timed out during this call, and the turn goes on. The session is gone: decide whether to continue in chat or bind again. If input may have run, check the window before sending more.
  stale        Observe again for a current element. If a window closed, target another in the same app session. Bind again if the session expired.
  blocked      Choose an allowed window or ask the person to clear the obstruction named in the message.
  unavailable  Follow the message and continue in chat.
After action_outcome_unknown, observe before deciding whether to send more input.
For needs_system_permission, ask the person to open the Rome app on the Mac and choose Grant access next to Let Rome use this Mac in the account menu, and name the permissions in error.details.missing when it lists them. Do not show a connect_service card or ask for an external computer_use connection.`;
